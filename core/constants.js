/** Versions whose durable formats this migration engine understands. */
export const SESSION_FORMAT_VERSION = 4
/** Workspace registries: v2 keeps `path` directly; v3 moves it into environments. */
export const WORKSPACE_UNIT_VERSIONS = [2, 3]
export const PROJECTION_CACHE_VERSION = 7

/** Current DSH release this adapter was verified against. */
export const SUPPORTED_DSH_VERSION = '0.2.3-alpha.4 / 0.4.0-rc.2'

export const PLUGIN_ID = 'qingchen-workspace-migrator'
export const PLUGIN_NAME = '@qingchen/dsh-workspace-migrator'
export const API_PREFIX = '/api/qingchen-workspace-migrator'

export const PLAN_SCHEMA_VERSION = 1
export const RESULT_SCHEMA_VERSION = 1
