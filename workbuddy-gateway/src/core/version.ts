/** 插件版本：宿主环境变量优先，缺省用构建时从 plugin.json 注入的版本。 */
export function pluginVersion(): string {
  return process.env.AICODE_PLUGIN_VERSION || __PLUGIN_VERSION__;
}
