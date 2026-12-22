// The package's OpenCode 1.x and Magpie plugin functions. OpenCode 1.x
// refuses a package whose exports include anything but plugin functions, so
// keep this entry point to the plugin export only.
export { ZhipuPlugin, ZhipuQingyanPlugin } from "./index.mjs";
