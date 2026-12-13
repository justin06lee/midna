declare const __MIDNA_GIT_SHA__: string | undefined;
declare const __MIDNA_BUILD_TIME__: string | undefined;

export const VERSION = "0.13.26";
export const GIT_SHA: string = typeof __MIDNA_GIT_SHA__ !== "undefined" ? __MIDNA_GIT_SHA__ : "dev";
export const BUILD_TIME: string | null = typeof __MIDNA_BUILD_TIME__ !== "undefined" ? __MIDNA_BUILD_TIME__ : null;
