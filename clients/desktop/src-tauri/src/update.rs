//! The Mac app keeps itself up to date (docs/desktop-updates.md).
//!
//! As it opens and every six hours after, it reads the latest release's
//! manifest (`latest.json` on GitHub: a version and the SHA-256 of
//! `midna.app.zip`). A newer one is downloaded, checked against that hash,
//! unpacked beside the app, and checked again where it matters: the unpacked
//! app must be midna, signed with midna's Developer ID and notarized by
//! Apple, and be the version the manifest named. Anything else is thrown
//! away and this version carries on.
//!
//! What passed waits for a quiet moment: no command of midna's running here
//! or just finished, nothing waiting for a yes, no install under way, and the
//! window either out of sight or the Mac left alone for a few minutes. Then
//! the old app is kept as `.midna.app.old`, the new one takes its place, and
//! the app starts again, hidden if it was hidden. A new version that doesn't
//! get its window loaded in two starts is put back on the third, and not
//! tried again.
//!
//! The signature is the same Developer ID on every release, so the grants
//! macOS keeps for the app (Accessibility, Screen Recording, …) carry over.
//! A build that isn't signed that way (a `make app` on a Mac without the
//! certificate) never updates itself: the swap would change who macOS thinks
//! it is.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// The newest release's manifest: GitHub sends this address on to the latest release that isn't a draft or a pre-release.
const MANIFEST_URL: &str = "https://github.com/justin06lee/midna/releases/latest/download/latest.json";
/// Where a release's files are. The app builds the address itself from the version: a manifest can't point it elsewhere.
const RELEASES: &str = "https://github.com/justin06lee/midna/releases/download";
pub const ASSET: &str = "midna.app.zip";
const BUNDLE_ID: &str = "sh.midna.desktop";

/// Who this app must be signed by to update itself: midna, under the team's Developer ID. It is the
/// designated requirement macOS files the app's permissions under, so what replaces it keeps them.
pub const SIGNED_BY_MIDNA: &str = r#"identifier "sh.midna.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "65UN46K6FA""#;
/// What a downloaded app must be before it is installed: the same, and notarized by Apple.
/// (scripts/release.ts checks a release against the same words before it publishes one.)
pub const RELEASE_REQUIREMENT: &str = r#"identifier "sh.midna.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "65UN46K6FA" and notarized"#;

const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);
/// After a check that failed (no network, GitHub down): sooner than a quarter of a day.
const RETRY_AFTER: Duration = Duration::from_secs(30 * 60);
const TICK: Duration = Duration::from_secs(30);
const FIRST_CHECK_AFTER: Duration = Duration::from_secs(20);
/// A turn's commands come in bursts: this long after the last one, midna is likely done with this Mac.
const AFTER_COMMAND: Duration = Duration::from_secs(120);
/// With the window in sight, the Mac must have been left alone this long.
const LEFT_ALONE: Duration = Duration::from_secs(180);
/// No release is anywhere near this; a download past it is not one.
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const FILE: &str = "update.json";

// ── versions and the manifest ────────────────────────────────────────────

/// "0.13.15" (or "v0.13.15") as numbers; anything else isn't a release.
pub fn parse(v: &str) -> Option<[u64; 3]> {
    let v = v.trim();
    let v = v.strip_prefix('v').unwrap_or(v);
    let mut parts = v.split('.');
    let mut out = [0u64; 3];
    for slot in &mut out {
        let p = parts.next()?;
        if p.is_empty() || p.len() > 9 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = p.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}

/// Whether release `a` is newer than `b`. Something that isn't a release is never newer, nor older.
pub fn newer(a: &str, b: &str) -> bool {
    matches!((parse(a), parse(b)), (Some(a), Some(b)) if a > b)
}

/// The release's `latest.json`.
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Manifest {
    pub version: String,
    /// Of midna.app.zip, in hex.
    pub sha256: String,
    #[serde(default)]
    pub size: Option<u64>,
}

/// A manifest as text, refused unless it names a release and a whole SHA-256.
pub fn manifest(text: &str) -> Result<Manifest, String> {
    let m: Manifest = serde_json::from_str(text).map_err(|e| format!("the release's manifest isn't readable: {e}"))?;
    let version = parse(&m.version).ok_or_else(|| format!("the release's manifest names \"{}\", which isn't a version", m.version.chars().take(40).collect::<String>()))?;
    if m.sha256.len() != 64 || !m.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("the release's manifest has no SHA-256 for the app".into());
    }
    if m.size.is_some_and(|s| s == 0 || s > MAX_BYTES) {
        return Err("the release's manifest gives the app an impossible size".into());
    }
    Ok(Manifest { version: format!("{}.{}.{}", version[0], version[1], version[2]), sha256: m.sha256.to_ascii_lowercase(), size: m.size })
}

/// Where a release's app is: always under midna's own releases.
pub fn asset_url(version: &str) -> String {
    format!("{RELEASES}/v{version}/{ASSET}")
}

/// The .app a binary runs from: `…/midna.app/Contents/MacOS/midna-desktop` gives `…/midna.app`.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    (macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && bundle.extension()? == "app").then(|| bundle.to_path_buf())
}

/// The old app, kept beside the new one until the new one has come up.
pub fn backup_of(bundle: &Path) -> PathBuf {
    bundle.with_file_name(format!(".{}.old", bundle.file_name().and_then(|n| n.to_str()).unwrap_or("midna.app")))
}

// ── a quiet moment ───────────────────────────────────────────────────────

/// What is going on at this Mac, as far as restarting the app goes.
#[derive(Debug, Clone, Copy)]
pub struct Moment {
    /// A command of midna's is running here.
    pub command_running: bool,
    /// How long since one last started or ended; None when none has run.
    pub since_command: Option<Duration>,
    /// Something waits for a yes on this computer.
    pub approvals: usize,
    /// The bundled `midna` is at work: a machine being set up from this app.
    pub installs: usize,
    pub window_in_sight: bool,
    /// How long the mouse and keyboard have been left alone.
    pub left_alone: Duration,
}

/// Whether the app can start again without anyone, midna included, noticing.
pub fn quiet(m: &Moment) -> bool {
    !m.command_running
        && m.approvals == 0
        && m.installs == 0
        && m.since_command.map_or(true, |d| d >= AFTER_COMMAND)
        && (!m.window_in_sight || m.left_alone >= LEFT_ALONE)
}

// ── what is remembered between starts ────────────────────────────────────

/// An update put in place, until the new version has shown it comes up.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Attempt {
    pub version: String,
    pub from: String,
    /// The old app, kept beside the new one.
    pub backup: String,
    /// How many times the new version has started without its window loading.
    #[serde(default)]
    pub starts: u32,
}

#[derive(Serialize, Deserialize, Debug, Default, Clone, PartialEq)]
pub struct Remembered {
    /// Updating by itself is turned off in Settings.
    #[serde(default)]
    pub off: bool,
    /// A version that didn't come up and was put back: not tried again.
    #[serde(default)]
    pub skip: Option<String>,
    #[serde(default)]
    pub attempt: Option<Attempt>,
}

#[derive(Debug, PartialEq)]
pub enum Start {
    Carry,
    /// The update never came up: put this app back (the path of the old one).
    PutBack(String),
    /// What an update left behind and nothing needs any more.
    Clear(String),
}

/// A start of the app, counted against the update that put it there. The third start of a version whose
/// window never loaded puts the old app back, where it is still there to put back.
pub fn on_start(r: &mut Remembered, current: &str, backup_there: impl Fn(&str) -> bool) -> Start {
    let Some(a) = r.attempt.as_mut() else { return Start::Carry };
    if a.version != current {
        // The update didn't take, or was undone by hand: this is some other version.
        let backup = a.backup.clone();
        r.attempt = None;
        return if backup_there(&backup) { Start::Clear(backup) } else { Start::Carry };
    }
    a.starts += 1;
    if a.starts > 2 && backup_there(&a.backup) {
        let backup = a.backup.clone();
        r.skip = Some(a.version.clone());
        r.attempt = None;
        return Start::PutBack(backup);
    }
    Start::Carry
}

// ── what the window is told ──────────────────────────────────────────────

#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct View {
    /// This app's version.
    pub current: String,
    /// Whether this build updates itself at all, and why not when it doesn't.
    pub supported: bool,
    pub why: Option<String>,
    /// Updating by itself is on.
    pub auto: bool,
    /// "idle", "checking", "downloading", "ready" (in place the moment it's quiet) or "failed".
    pub phase: &'static str,
    /// The newer release, once one is known of.
    pub version: Option<String>,
    pub error: Option<String>,
    /// When a check last answered (epoch ms).
    pub checked_at: Option<u64>,
}

#[derive(Default)]
pub struct Updater {
    view: View,
    /// A release unpacked beside the app and checked: its version and where it is.
    staged: Option<(String, PathBuf)>,
    /// A check or a download is under way.
    working: bool,
    /// Versions that failed their checks in this run: not fetched again until the app restarts.
    refused: Vec<String>,
    next_check: Option<SystemTime>,
    remembered: Remembered,
    bundle: Option<PathBuf>,
}

pub type Shared = Mutex<Updater>;

/// How many runs of the bundled `midna` are under way (lib.rs counts them): an install isn't cut short by a restart.
#[derive(Default)]
pub struct Installs(pub AtomicUsize);

pub struct InstallGuard<'a>(&'a AtomicUsize);
impl<'a> InstallGuard<'a> {
    pub fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(count)
    }
}
impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn current(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn with<T>(app: &AppHandle, f: impl FnOnce(&mut Updater) -> T) -> T {
    let shared = app.state::<Shared>();
    let mut u = shared.lock().unwrap();
    f(&mut u)
}

/// Change what the window is told, and tell it.
fn show(app: &AppHandle, f: impl FnOnce(&mut Updater)) {
    let view = with(app, |u| {
        f(u);
        u.view.clone()
    });
    let _ = app.emit("update", view);
}

fn off_by_environment() -> bool {
    std::env::var("MIDNA_NO_AUTO_UPDATE").is_ok_and(|v| !v.is_empty() && v != "0")
}

// ── starting ─────────────────────────────────────────────────────────────

/// Called as the app starts, before its window: counts this start against an update in progress, and puts
/// the old app back when the new one has failed to come up twice. True when the app is on its way out.
pub fn started(app: &AppHandle) -> bool {
    let mut remembered: Remembered = crate::hands::load(app, FILE);
    let before = remembered.clone();
    let action = on_start(&mut remembered, &current(app), |b| Path::new(b).is_dir());
    if remembered != before {
        crate::hands::save(app, FILE, &remembered);
    }
    let bundle = std::env::current_exe().ok().and_then(|e| bundle_of(&e));
    app.manage(Mutex::new(Updater {
        view: View { current: current(app), auto: !remembered.off && !off_by_environment(), phase: "idle", ..Default::default() },
        remembered,
        bundle: bundle.clone(),
        ..Default::default()
    }));
    app.manage(Installs::default());
    match (action, bundle) {
        (Start::PutBack(backup), Some(bundle)) => {
            let failed = bundle.with_file_name(format!(".{}.failed", bundle.file_name().and_then(|n| n.to_str()).unwrap_or("midna.app")));
            let _ = std::fs::remove_dir_all(&failed);
            if std::fs::rename(&bundle, &failed).is_ok() {
                if std::fs::rename(&backup, &bundle).is_ok() {
                    eprintln!("update: midna {} didn't come up twice; the version before it is back", current(app));
                    let _ = std::fs::remove_dir_all(&failed);
                    relaunch(&bundle, std::env::args().any(|a| a == "--hidden"), true);
                    return true;
                }
                let _ = std::fs::rename(&failed, &bundle);
            }
            false
        }
        (Start::Clear(backup), _) => {
            let _ = std::fs::remove_dir_all(backup);
            false
        }
        _ => false,
    }
}

/// The window has loaded: this version comes up, and the one before it is no longer kept.
fn healthy(app: &AppHandle) {
    let version = current(app);
    let done = with(app, |u| match &u.remembered.attempt {
        Some(a) if a.version == version => {
            let backup = a.backup.clone();
            u.remembered.attempt = None;
            Some((backup, u.remembered.clone()))
        }
        _ => None,
    });
    if let Some((backup, remembered)) = done {
        crate::hands::save(app, FILE, &remembered);
        std::thread::spawn(move || {
            let _ = std::fs::remove_dir_all(backup);
        });
    }
}

/// Start the app again from its bundle once this process has gone, through LaunchServices rather than as a
/// child: started at login, this process is launchd's job, and what it leaves in its own group dies with it.
fn relaunch(bundle: &Path, hidden: bool, background: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let mut open = String::from("while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open -n");
        if background {
            open.push_str(" -g");
        }
        open.push_str(" \"$2\"");
        if hidden {
            open.push_str(" --args --hidden");
        }
        let _ = std::process::Command::new("/bin/sh")
            .args(["-c", &open, "midna-update", &std::process::id().to_string()])
            .arg(bundle)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .spawn();
    }
    #[cfg(not(unix))]
    let _ = (bundle, hidden, background);
}

/// Whether this build may replace itself, and why not when it may not.
async fn supported(bundle: Option<&Path>) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Only the Mac app updates itself.".into());
    }
    if cfg!(debug_assertions) {
        return Err("A development build doesn't update itself.".into());
    }
    let Some(bundle) = bundle else { return Err("midna isn't running from an app, so it doesn't update itself.".into()) };
    if bundle.components().any(|c| c.as_os_str() == "AppTranslocation") {
        return Err("Move midna into your Applications folder and open it from there, so it can update itself.".into());
    }
    let Some(parent) = bundle.parent() else { return Err("midna can't tell where it is installed.".into()) };
    let probe = parent.join(format!(".midna-update-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
        }
        Err(_) => return Err(format!("midna can't write to {}, so it can't replace itself there.", parent.display())),
    }
    if !codesign(bundle, SIGNED_BY_MIDNA, false).await? {
        return Err("This build isn't signed with midna's Developer ID, so it doesn't update itself: a release would lose the permissions it was granted.".into());
    }
    Ok(())
}

// ── checking, downloading, verifying ─────────────────────────────────────

async fn run(program: &str, args: &[&std::ffi::OsStr], limit: Duration) -> Result<(bool, String), String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(limit, cmd.output()).await.map_err(|_| format!("{program} took too long"))?.map_err(|e| format!("couldn't run {program}: {e}"))?;
    Ok((out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)).trim().to_string()))
}

/// Whether the app at `path` satisfies a code requirement, its seal intact. `deep` checks what is nested in it too.
async fn codesign(path: &Path, requirement: &str, deep: bool) -> Result<bool, String> {
    let requirement = format!("-R={requirement}");
    let mut args: Vec<&std::ffi::OsStr> = vec!["--verify".as_ref(), "--strict".as_ref()];
    if deep {
        args.push("--deep".as_ref());
    }
    args.push(requirement.as_ref());
    args.push(path.as_os_str());
    Ok(run("/usr/bin/codesign", &args, Duration::from_secs(180)).await?.0)
}

async fn plist(app: &Path, key: &str) -> Result<String, String> {
    let info = app.join("Contents").join("Info.plist");
    let (ok, out) = run("/usr/bin/plutil", &["-extract".as_ref(), key.as_ref(), "raw".as_ref(), "-o".as_ref(), "-".as_ref(), info.as_os_str()], Duration::from_secs(20)).await?;
    if ok {
        Ok(out)
    } else {
        Err(format!("the app has no {key}"))
    }
}

/// The checks an unpacked app must pass before it may replace this one: it is midna.app itself and no
/// link to something else, signed with midna's Developer ID and notarized, every nested binary too, and
/// the very version the manifest named.
pub async fn verify(app: &Path, version: &str) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(app).map_err(|_| "the download holds no midna.app".to_string())?;
    if !meta.is_dir() {
        return Err("the download's midna.app isn't an app".into());
    }
    if !codesign(app, RELEASE_REQUIREMENT, true).await? {
        return Err("the downloaded app isn't signed and notarized as midna's, so it wasn't installed".into());
    }
    let id = plist(app, "CFBundleIdentifier").await?;
    if id != BUNDLE_ID {
        return Err(format!("the downloaded app is {id}, not midna"));
    }
    let found = plist(app, "CFBundleShortVersionString").await?;
    if parse(&found) != parse(version) {
        return Err(format!("the downloaded app is midna {found}, not the {version} the release named"));
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Fetch `url` into `to`, giving up past `MAX_BYTES` or when it stalls; answers the SHA-256 of what arrived.
async fn download(http: &reqwest::Client, url: &str, to: &Path) -> Result<String, String> {
    use futures_util::StreamExt;
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    let res = http.get(url).send().await.map_err(|e| format!("couldn't reach the release: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("the release's app answered {}", res.status()));
    }
    let mut file = tokio::fs::File::create(to).await.map_err(|e| format!("couldn't write the download: {e}"))?;
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut stream = res.bytes_stream();
    loop {
        let chunk = match tokio::time::timeout(Duration::from_secs(90), stream.next()).await {
            Err(_) => return Err("the download stalled".into()),
            Ok(None) => break,
            Ok(Some(Err(e))) => return Err(format!("the download broke off: {e}")),
            Ok(Some(Ok(c))) => c,
        };
        total += chunk.len() as u64;
        if total > MAX_BYTES {
            return Err("the download is far larger than any release".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| format!("couldn't write the download: {e}"))?;
    }
    file.flush().await.map_err(|e| format!("couldn't write the download: {e}"))?;
    Ok(hex(&hash.finalize()))
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .user_agent("midna-desktop")
        .build()
        .map_err(|e| e.to_string())
}

/// Ask for the latest release; a newer one is downloaded, unpacked beside the app and checked. Ok(None) when
/// this is the latest. What comes back is ready to put in place.
async fn fetch(app: &AppHandle, bundle: &Path) -> Result<Option<(String, PathBuf)>, String> {
    let http = http()?;
    let res = tokio::time::timeout(Duration::from_secs(30), http.get(MANIFEST_URL).send()).await.map_err(|_| "the release didn't answer".to_string())?.map_err(|e| format!("couldn't reach the release: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("the release's manifest answered {}", res.status()));
    }
    let text = tokio::time::timeout(Duration::from_secs(30), res.text()).await.map_err(|_| "the release didn't answer".to_string())?.map_err(|e| e.to_string())?;
    if text.len() > 64 * 1024 {
        return Err("the release's manifest is far too large".into());
    }
    let m = manifest(&text)?;
    let (skip, refused, staged) = with(app, |u| (u.remembered.skip.clone(), u.refused.contains(&m.version), u.staged.clone()));
    show(app, |u| u.view.checked_at = Some(now_ms()));
    if !newer(&m.version, &current(app)) || skip.as_deref() == Some(m.version.as_str()) || refused {
        return Ok(None);
    }
    if let Some((version, path)) = staged {
        if version == m.version && path.is_dir() {
            return Ok(Some((version, path)));
        }
    }
    show(app, |u| {
        u.view.phase = "downloading";
        u.view.version = Some(m.version.clone());
        u.view.error = None;
    });
    let parent = bundle.parent().ok_or("midna can't tell where it is installed")?;
    let staging = parent.join(".midna-update");
    let _ = tokio::fs::remove_dir_all(&staging).await;
    tokio::fs::create_dir_all(&staging).await.map_err(|e| format!("couldn't make room for the update: {e}"))?;
    let result = async {
        let zip = staging.join(ASSET);
        let sum = tokio::time::timeout(Duration::from_secs(30 * 60), download(&http, &asset_url(&m.version), &zip)).await.map_err(|_| "the download took too long".to_string())??;
        if sum != m.sha256 {
            return Err("the download doesn't match the release's checksum, so it wasn't installed".to_string());
        }
        let unpacked = staging.join("app");
        let (ok, out) = run("/usr/bin/ditto", &["-x".as_ref(), "-k".as_ref(), zip.as_os_str(), unpacked.as_os_str()], Duration::from_secs(300)).await?;
        if !ok {
            return Err(format!("couldn't unpack the download: {}", out.lines().last().unwrap_or("")));
        }
        let _ = tokio::fs::remove_file(&zip).await;
        let new = unpacked.join("midna.app");
        verify(&new, &m.version).await?;
        Ok(new)
    }
    .await;
    match result {
        Ok(new) => Ok(Some((m.version, new))),
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            // A release that fails its checks isn't fetched over and over: not again until the app restarts.
            with(app, |u| u.refused.push(m.version.clone()));
            Err(e)
        }
    }
}

/// One check, start to finish: the window is told at each step, and a failure leaves this version running.
async fn check(app: &AppHandle) {
    let Some(bundle) = with(app, |u| if u.working || !u.view.supported { None } else { u.bundle.clone() }) else { return };
    show(app, |u| {
        u.working = true;
        if u.view.phase != "ready" {
            u.view.phase = "checking";
        }
        u.view.error = None;
    });
    let result = fetch(app, &bundle).await;
    show(app, |u| {
        u.working = false;
        match result {
            Ok(Some((version, path))) => {
                u.view.phase = "ready";
                u.view.version = Some(version.clone());
                u.staged = Some((version, path));
                u.next_check = Some(SystemTime::now() + CHECK_EVERY);
            }
            Ok(None) => {
                if u.staged.is_none() {
                    u.view.phase = "idle";
                    u.view.version = None;
                }
                u.next_check = Some(SystemTime::now() + CHECK_EVERY);
            }
            Err(e) => {
                eprintln!("update: {e}");
                u.staged = None;
                u.view.phase = "failed";
                u.view.error = Some(e);
                u.next_check = Some(SystemTime::now() + RETRY_AFTER);
            }
        }
    });
}

// ── putting it in place ──────────────────────────────────────────────────

fn moment(app: &AppHandle) -> Moment {
    let (command_running, last, approvals) = {
        let shared = app.state::<crate::hands::Shared>();
        let h = shared.lock().unwrap();
        (h.active.is_some(), h.last_command_ms, h.approvals.len())
    };
    let window_in_sight = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false));
    Moment {
        command_running,
        since_command: (last > 0).then(|| Duration::from_millis(now_ms().saturating_sub(last))),
        approvals,
        installs: app.state::<Installs>().0.load(Ordering::SeqCst),
        window_in_sight,
        left_alone: Duration::from_secs_f64(crate::hands::left_alone_secs().max(0.0)),
    }
}

/// Put the checked release in place of this app and start it. It is checked once more first: it has sat
/// on disk since it was unpacked. On any failure this version stays, and says why.
async fn install(app: &AppHandle, by_hand: bool) -> Result<(), String> {
    let (staged, bundle) = with(app, |u| (u.staged.clone(), u.bundle.clone()));
    let (Some((version, new)), Some(bundle)) = (staged, bundle) else { return Err("there is no update ready".into()) };
    let from = current(app);
    let swapped = async {
        if !newer(&version, &from) {
            return Err(format!("midna {version} isn't newer than this one"));
        }
        verify(&new, &version).await?;
        let backup = backup_of(&bundle);
        let _ = tokio::fs::remove_dir_all(&backup).await;
        // Written first: if the new version never comes up, its own start finds this and puts the old one back.
        let remembered = with(app, |u| {
            u.remembered.attempt = Some(Attempt { version: version.clone(), from: from.clone(), backup: backup.to_string_lossy().into_owned(), starts: 0 });
            u.remembered.clone()
        });
        crate::hands::save(app, FILE, &remembered);
        tokio::fs::rename(&bundle, &backup).await.map_err(|e| format!("couldn't move the app aside: {e}"))?;
        if let Err(e) = tokio::fs::rename(&new, &bundle).await {
            let _ = tokio::fs::rename(&backup, &bundle).await;
            return Err(format!("couldn't put the new app in place: {e}"));
        }
        Ok(())
    }
    .await;
    if let Err(e) = swapped {
        eprintln!("update: {e}");
        let remembered = with(app, |u| {
            u.remembered.attempt = None;
            u.staged = None;
            u.refused.push(version.clone());
            u.remembered.clone()
        });
        crate::hands::save(app, FILE, &remembered);
        if let Some(parent) = bundle.parent() {
            let _ = tokio::fs::remove_dir_all(parent.join(".midna-update")).await;
        }
        show(app, |u| {
            u.view.phase = "failed";
            u.view.error = Some(e.clone());
        });
        return Err(e);
    }
    if let Some(parent) = bundle.parent() {
        let _ = tokio::fs::remove_dir_all(parent.join(".midna-update")).await;
    }
    eprintln!("update: midna {version} is in place of {from}; starting it");
    let hidden = !app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(true));
    relaunch(&bundle, hidden, !by_hand);
    app.exit(0);
    Ok(())
}

/// Watch for releases for as long as the app runs.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let bundle = with(&app, |u| u.bundle.clone());
        let support = supported(bundle.as_deref()).await;
        show(&app, |u| {
            u.view.supported = support.is_ok();
            u.view.why = support.err();
        });
        if !with(&app, |u| u.view.supported) {
            return;
        }
        // What an earlier run left half done.
        if let Some(parent) = bundle.as_deref().and_then(Path::parent) {
            let _ = tokio::fs::remove_dir_all(parent.join(".midna-update")).await;
        }
        tokio::time::sleep(FIRST_CHECK_AFTER).await;
        loop {
            let (auto, ready, due) = with(&app, |u| (u.view.auto, u.staged.is_some(), u.next_check.map_or(true, |t| SystemTime::now() >= t)));
            if auto && ready && quiet(&moment(&app)) {
                // Still quiet a moment later: a command may have been on its way.
                tokio::time::sleep(Duration::from_secs(3)).await;
                if quiet(&moment(&app)) && install(&app, false).await.is_ok() {
                    return;
                }
            } else if auto && due {
                check(&app).await;
            }
            tokio::time::sleep(TICK).await;
        }
    });
}

// ── what the window asks ─────────────────────────────────────────────────

/// What Settings shows. The window asks as it loads, so it is also how a new version shows it came up.
#[tauri::command]
pub fn update_status(app: AppHandle) -> View {
    healthy(&app);
    with(&app, |u| u.view.clone())
}

/// Check now, whatever the clock says.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> View {
    check(&app).await;
    with(&app, |u| u.view.clone())
}

/// Restart into the update now. Refused only while midna is in the middle of something on this Mac.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let m = moment(&app);
    if m.command_running {
        return Err("midna is using this computer right now; it restarts when that is done".into());
    }
    if m.installs > 0 {
        return Err("midna is setting a machine up from here; it restarts when that is done".into());
    }
    install(&app, true).await
}

/// Turn updating by itself on or off.
#[tauri::command]
pub fn update_set_auto(app: AppHandle, on: bool) -> View {
    let remembered = with(&app, |u| {
        u.remembered.off = !on;
        u.view.auto = on && !off_by_environment();
        u.remembered.clone()
    });
    crate::hands::save(&app, FILE, &remembered);
    with(&app, |u| u.view.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_as_numbers_and_only_releases_count() {
        assert_eq!(parse("0.13.15"), Some([0, 13, 15]));
        assert_eq!(parse("v1.2.3"), Some([1, 2, 3]));
        for bad in ["", "1.2", "1.2.3.4", "1.2.x", "1.2.-3", "1..3", "0.13.15-beta", " 1.2.3\n9", "99999999999.1.1", "1.2.3/../x"] {
            assert_eq!(parse(bad), None, "{bad:?}");
        }
        assert!(newer("0.13.15", "0.13.14"));
        assert!(newer("0.14.0", "0.13.99"));
        assert!(newer("0.13.10", "0.13.9"));
        assert!(!newer("0.13.14", "0.13.14"));
        assert!(!newer("0.13.13", "0.13.14"));
        assert!(!newer("latest", "0.13.14"));
        assert!(!newer("0.13.15", "dev"));
    }

    #[test]
    fn a_manifest_must_name_a_release_and_a_whole_checksum() {
        let sum = "A".repeat(64);
        let m = manifest(&format!(r#"{{"version":"v0.13.15","sha256":"{sum}","size":194000000,"notes":"ignored"}}"#)).unwrap();
        assert_eq!(m, Manifest { version: "0.13.15".into(), sha256: "a".repeat(64), size: Some(194_000_000) });
        assert!(manifest("<html>Not Found</html>").is_err());
        assert!(manifest(r#"{"version":"0.13.15"}"#).is_err());
        assert!(manifest(&format!(r#"{{"version":"../../x","sha256":"{sum}"}}"#)).is_err());
        assert!(manifest(r#"{"version":"0.13.15","sha256":"abc"}"#).is_err());
        assert!(manifest(&format!(r#"{{"version":"0.13.15","sha256":"{}"}}"#, "z".repeat(64))).is_err());
        assert!(manifest(&format!(r#"{{"version":"0.13.15","sha256":"{sum}","size":0}}"#)).is_err());
    }

    #[test]
    fn the_app_is_fetched_only_from_midnas_own_releases() {
        assert_eq!(asset_url("0.13.15"), "https://github.com/justin06lee/midna/releases/download/v0.13.15/midna.app.zip");
        assert!(MANIFEST_URL.starts_with("https://github.com/justin06lee/midna/releases/"));
    }

    #[test]
    fn what_a_release_must_be_is_what_this_app_is_plus_notarized() {
        assert_eq!(RELEASE_REQUIREMENT, format!("{SIGNED_BY_MIDNA} and notarized"));
        assert!(SIGNED_BY_MIDNA.contains(r#"identifier "sh.midna.desktop""#) && SIGNED_BY_MIDNA.contains(r#"certificate leaf[subject.OU] = "65UN46K6FA""#) && SIGNED_BY_MIDNA.contains("anchor apple generic"));
    }

    #[test]
    fn the_bundle_is_found_from_the_binary_and_the_old_one_kept_beside_it() {
        assert_eq!(bundle_of(Path::new("/Users/j/Applications/midna.app/Contents/MacOS/midna-desktop")), Some(PathBuf::from("/Users/j/Applications/midna.app")));
        assert_eq!(bundle_of(Path::new("/repo/target/release/midna-desktop")), None);
        assert_eq!(bundle_of(Path::new("/x/midna.app/Contents/Resources/midna-desktop")), None);
        assert_eq!(backup_of(Path::new("/Applications/midna.app")), PathBuf::from("/Applications/.midna.app.old"));
    }

    fn calm() -> Moment {
        Moment { command_running: false, since_command: None, approvals: 0, installs: 0, window_in_sight: false, left_alone: Duration::ZERO }
    }

    #[test]
    fn it_restarts_only_when_nobody_would_notice() {
        assert!(quiet(&calm()));
        // midna is using this Mac, or just was.
        assert!(!quiet(&Moment { command_running: true, ..calm() }));
        assert!(!quiet(&Moment { since_command: Some(Duration::from_secs(30)), ..calm() }));
        assert!(quiet(&Moment { since_command: Some(Duration::from_secs(121)), ..calm() }));
        // Something waits for a yes here, or a machine is being set up.
        assert!(!quiet(&Moment { approvals: 1, ..calm() }));
        assert!(!quiet(&Moment { installs: 1, ..calm() }));
        // The window is up and someone is at the Mac.
        assert!(!quiet(&Moment { window_in_sight: true, left_alone: Duration::from_secs(20), ..calm() }));
        assert!(quiet(&Moment { window_in_sight: true, left_alone: Duration::from_secs(181), ..calm() }));
        // Hidden in the menu bar, it doesn't matter who is typing.
        assert!(quiet(&Moment { window_in_sight: false, left_alone: Duration::ZERO, ..calm() }));
    }

    fn updating() -> Remembered {
        Remembered { off: false, skip: None, attempt: Some(Attempt { version: "0.13.15".into(), from: "0.13.14".into(), backup: "/a/.midna.app.old".into(), starts: 0 }) }
    }

    #[test]
    fn a_version_that_doesnt_come_up_twice_is_put_back_and_not_tried_again() {
        let mut r = updating();
        assert_eq!(on_start(&mut r, "0.13.15", |_| true), Start::Carry);
        assert_eq!(on_start(&mut r, "0.13.15", |_| true), Start::Carry);
        assert_eq!(r.attempt.as_ref().unwrap().starts, 2);
        assert_eq!(on_start(&mut r, "0.13.15", |_| true), Start::PutBack("/a/.midna.app.old".into()));
        assert_eq!(r, Remembered { off: false, skip: Some("0.13.15".into()), attempt: None });
        // Nothing in the way of the next start, or of a later release.
        assert_eq!(on_start(&mut r, "0.13.14", |_| true), Start::Carry);
    }

    #[test]
    fn with_nothing_to_put_back_the_new_version_just_keeps_starting() {
        let mut r = updating();
        for _ in 0..5 {
            assert_eq!(on_start(&mut r, "0.13.15", |_| false), Start::Carry);
        }
        assert!(r.attempt.is_some() && r.skip.is_none());
    }

    #[test]
    fn an_update_that_didnt_take_leaves_nothing_behind() {
        let mut r = updating();
        assert_eq!(on_start(&mut r, "0.13.14", |_| true), Start::Clear("/a/.midna.app.old".into()));
        assert_eq!(r, Remembered::default());
        let mut r = updating();
        assert_eq!(on_start(&mut r, "0.13.14", |_| false), Start::Carry);
        assert_eq!(on_start(&mut Remembered::default(), "0.13.14", |_| true), Start::Carry);
    }

    #[test]
    fn what_is_remembered_reads_back_and_an_older_file_still_reads() {
        let r = updating();
        assert_eq!(serde_json::from_str::<Remembered>(&serde_json::to_string(&r).unwrap()).unwrap(), r);
        assert_eq!(serde_json::from_str::<Remembered>("{}").unwrap(), Remembered::default());
    }

    /// The checks themselves, against real apps on a Mac. Not part of a plain `cargo test`:
    ///   MIDNA_TEST_RELEASE=<a released midna.app> MIDNA_TEST_RELEASE_VERSION=<its version> \
    ///   MIDNA_TEST_UNNOTARIZED=<a Developer ID build Apple never notarized> cargo test real_apps -- --ignored
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore]
    async fn real_apps_pass_or_fail_the_checks() {
        let release = PathBuf::from(std::env::var("MIDNA_TEST_RELEASE").expect("MIDNA_TEST_RELEASE"));
        let version = std::env::var("MIDNA_TEST_RELEASE_VERSION").expect("MIDNA_TEST_RELEASE_VERSION");
        let unnotarized = PathBuf::from(std::env::var("MIDNA_TEST_UNNOTARIZED").expect("MIDNA_TEST_UNNOTARIZED"));

        // A release, as it is.
        verify(&release, &version).await.expect("a released app passes");
        // The same app under another version's name.
        assert!(verify(&release, "99.0.0").await.unwrap_err().contains("not the 99.0.0"));
        // Signed with midna's Developer ID, but never notarized.
        assert!(codesign(&unnotarized, SIGNED_BY_MIDNA, true).await.unwrap(), "the unnotarized build is midna's own");
        assert!(verify(&unnotarized, &version).await.unwrap_err().contains("isn't signed and notarized"));

        let dir = std::env::temp_dir().join(format!("midna-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let copy = |name: &str| {
            let to = dir.join(name).join("midna.app");
            std::fs::create_dir_all(to.parent().unwrap()).unwrap();
            assert!(std::process::Command::new("/usr/bin/ditto").arg(&release).arg(&to).status().unwrap().success());
            to
        };
        // A faithful copy still passes: the checks are of the app, not of where it sits.
        verify(&copy("copy"), &version).await.expect("a copy of a released app passes");
        // One file changed after signing.
        let tampered = copy("tampered");
        std::fs::write(tampered.join("Contents/Resources/extra.txt"), b"added after signing").unwrap();
        assert!(verify(&tampered, &version).await.unwrap_err().contains("isn't signed and notarized"));
        // Its binary swapped for another.
        let swapped = copy("swapped");
        std::fs::copy("/bin/echo", swapped.join("Contents/MacOS/midna")).unwrap();
        assert!(verify(&swapped, &version).await.is_err());
        // Signed again by nobody in particular.
        let adhoc = copy("adhoc");
        assert!(std::process::Command::new("/usr/bin/codesign").args(["--force", "--deep", "-s", "-"]).arg(&adhoc).output().unwrap().status.success());
        assert!(verify(&adhoc, &version).await.unwrap_err().contains("isn't signed and notarized"));
        // A link to the real thing, and nothing at all.
        std::os::unix::fs::symlink(&release, dir.join("link.app")).unwrap();
        assert!(verify(&dir.join("link.app"), &version).await.unwrap_err().contains("isn't an app"));
        assert!(verify(&dir.join("nothing.app"), &version).await.unwrap_err().contains("holds no midna.app"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_run_of_the_bundled_cli_is_counted_until_it_ends() {
        let n = AtomicUsize::new(0);
        {
            let _a = InstallGuard::new(&n);
            let _b = InstallGuard::new(&n);
            assert_eq!(n.load(Ordering::SeqCst), 2);
        }
        assert_eq!(n.load(Ordering::SeqCst), 0);
    }
}
