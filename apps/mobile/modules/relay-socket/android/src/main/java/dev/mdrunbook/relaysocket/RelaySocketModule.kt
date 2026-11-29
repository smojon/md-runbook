package dev.mdrunbook.relaysocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Android: React Native's WebSocket (OkHttp) follows 3xx redirects, and would send the upgrade's
 * headers, the relay token's subprotocol among them, to wherever a redirect points. A relay never
 * redirects /v1/connect: no redirects at all for the app's WebSockets (as fetch in
 * src/net/noRedirect.ts). Set when the module is created, and again before each relay connection
 * (ssh/wsStream.ts calls noRedirects()). iOS's SocketRocket never follows a redirect.
 */
class RelaySocketModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RelaySocket")

    OnCreate { install() }

    Function("noRedirects") {
      install()
      true
    }
  }

  private fun install() {
    WebSocketModule.setCustomClientBuilder { builder -> builder.followRedirects(false).followSslRedirects(false) }
  }
}
