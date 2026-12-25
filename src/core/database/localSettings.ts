/** Credentials may travel with a full local backup, never through automatic sync. */
const protectedFields: Record<string, readonly string[]> = {
  'ext-ai-coach::ai_coach_settings_v1': ['apiKey'],
  'user_center::api_key_vault_v1': ['apiKey'],
  'user_center::skill_cloud_config_v1': ['customEndpointUrl', 'customBearerToken'],
  '__sync__::webdav_config': ['password', 'username', 'baseUrl'],
  '__quiz_bot__::grok_webhook_v1': ['webhookUrl', 'webhookKey', 'directBaseUrl', 'directApiKey'],
  'ext-miraa-studio::prefs': ['ai.apiKey'],
};

const deviceOnly = new Set([
  '__core__::device_id',
  '__sync__::sync_state',
  'user_center::device_profile_v1',
  'user_center::linked_devices_cache_v1',
  'ext-ai-coach::skill_export_meta_v1',
  'ext-ai-coach::skill_sync_pending_v1',
  'ext-walkman::local_playback_state_v1',
  'ext-walkman::native_cache_index_v1',
  'core-study::home_mask_state_v1',
  'core-study::home_group_lock_v1',
  'ext-miraa-studio::playback_progress_v1',
]);

export function isConnectionSetting(pluginId: string, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(protectedFields, pluginId + '::' + key);
}

export function isDeviceOnly(pluginId: string, key: string): boolean {
  return deviceOnly.has(pluginId + '::' + key);
}

export function isLocalSetting(pluginId: string, key: string): boolean {
  return pluginId.startsWith('__') || isConnectionSetting(pluginId, key) || isDeviceOnly(pluginId, key);
}

/** Keep a configured endpoint and its credential as a pair. */
export function preserveLocalConnection(pluginId: string, key: string, json: string): boolean {
  const fields = protectedFields[pluginId + '::' + key];
  if (!fields) return false;
  try {
    const value: unknown = JSON.parse(json);
    return fields.some(path => {
      let field = value;
      for (const name of path.split('.')) {
        if (!field || typeof field !== 'object') return false;
        field = (field as Record<string, unknown>)[name];
      }
      return typeof field === 'string' && field.trim().length > 0;
    });
  } catch {
    return true;
  }
}
