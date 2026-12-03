import { useEffect, useState } from "react";
import { onUpdate, updateStatus, type UpdateView } from "./host";

/**
 * Where the app stands on updating itself, kept current as it checks,
 * downloads and gets a version ready. Null in the browser and until the app
 * has answered. The first ask is also how a new version says it came up.
 */
export function useUpdate(): { update: UpdateView | null; setUpdate: (u: UpdateView | null) => void } {
  const [update, setUpdate] = useState<UpdateView | null>(null);
  useEffect(() => {
    let off = () => {};
    let gone = false;
    void updateStatus().then((u) => !gone && setUpdate(u), () => {});
    void onUpdate((u) => !gone && setUpdate(u)).then((f) => (gone ? f() : (off = f)));
    return () => {
      gone = true;
      off();
    };
  }, []);
  return { update, setUpdate };
}
