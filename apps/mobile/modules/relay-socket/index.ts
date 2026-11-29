/**
 * Android only: React Native's WebSocket without redirects (RelaySocketModule.kt). Null on iOS
 * (SocketRocket never follows one), the web and in Jest.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';

export interface RelaySocketModule {
  /** Sets the WebSocket client to follow no redirect; true once set. */
  noRedirects(): boolean;
}

export const RelaySocket = requireOptionalNativeModule<RelaySocketModule>('RelaySocket');
