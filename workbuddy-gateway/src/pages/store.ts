import { ref } from 'vue';
import { invoke } from './format';

export interface GatewayStatus {
  running: boolean;
  port: number;
  accounts: number;
  version: string;
  host?: string;
  lan?: boolean;
  baseUrl?: string;
  claudeUrl?: string;
  lanUrl?: string;
  enabled?: number;
  invalid?: number;
  error?: string;
}

export const gatewayStatus = ref<GatewayStatus>({ running: false, port: 0, accounts: 0, version: '' });
export const gatewayLoading = ref(false);
export const gatewayError = ref('');

export async function refreshGateway(): Promise<void> {
  gatewayLoading.value = true;
  gatewayError.value = '';
  try {
    gatewayStatus.value = await invoke<GatewayStatus>('tools.status');
  } catch (e) {
    gatewayError.value = e instanceof Error ? e.message : String(e);
  } finally {
    gatewayLoading.value = false;
  }
}
