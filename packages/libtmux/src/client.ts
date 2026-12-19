import { CLIENT_ALIASES } from "./_generated/field_aliases.js";
import { refreshedHandle } from "./_internal/operations/refreshed.js";
import { paneOfPlacement, sessionOf, windowOfPlacement } from "./_internal/operations/relations.js";
import { detachClient, switchClient } from "./_internal/operations/shell.js";
import {
  installLiveHandlePrototype,
  liveHandlesEqual,
  originGraphForHandle,
  requireSameServer,
  runtimeForHandle,
} from "./_internal/runtime/live_handle.js";
import type { DecodedFormatValue, RowWithIdentities } from "./field_types.js";
import type { Pane } from "./pane.js";
import type { Server } from "./server.js";
import type { Session } from "./session.js";
import type { Window } from "./window.js";

/**
 * A client observed by {@link Server.clients}.
 *
 * The session, window and pane belong to the snapshot that produced this
 * handle. Detaching the client leaves those values intact. To see who
 * is still attached, read {@link Server.clients} again.
 */
export class Client {
  declare private readonly clientBrand: undefined;
  /**
   * The server this handle addresses.
   *
   * ```ts
   * client.server.socketPath;
   * ```
   */
  declare readonly server: Server;
  /** Render the handle for logs and error messages. */
  declare toString: () => string;

  private constructor() {
    throw new Error("Client cannot be constructed directly");
  }

  /**
   * The session this client was attached to when tmux reported it.
   *
   * ```ts
   * client.session?.name;
   * ```
   */
  get session(): Session | undefined {
    return sessionOf(originGraphForHandle(this), this.format.session_id);
  }

  /**
   * The window placement this client showed in the snapshot.
   *
   * ```ts
   * client.window?.name;
   * ```
   */
  get window(): Window | undefined {
    return windowOfPlacement(originGraphForHandle(this), this);
  }

  /**
   * The active pane this client showed in the snapshot.
   *
   * ```ts
   * client.pane?.id;
   * ```
   */
  get pane(): Pane | undefined {
    return paneOfPlacement(originGraphForHandle(this), this);
  }

  /**
   * Read the client with this name in a new snapshot.
   *
   * @throws LibTmuxError if the server no longer lists that client.
   *
   * ```ts
   * const later = await client.refreshed();
   * later.session?.name;
   * ```
   */
  refreshed(): Promise<Client> {
    return refreshedHandle(this, runtimeForHandle(this));
  }

  /**
   * Detach this client from its server.
   *
   * ```ts
   * await client.detach();
   * ```
   */
  detach(): Promise<void> {
    return detachClient(runtimeForHandle(this), { client: this.name });
  }

  /**
   * Point this client at a different session.
   *
   * ```ts
   * await client.switchTo(session);
   * ```
   */
  switchTo(session: Session): Promise<void> {
    requireSameServer(this, session, "switchTo");
    return switchClient(runtimeForHandle(this), this.name, session.id);
  }

  equals(other: unknown): boolean {
    return liveHandlesEqual(this, other);
  }

  // <libtmux-generated-fields>
  /**
   * Raw tmux values from this snapshot, keyed by format name.
   *
   * ```ts
   * client.format.client_name;
   * ```
   */
  declare readonly format: RowWithIdentities<"client_name">;
  /** `client.activity` reads `#{client_activity}`. */
  declare readonly activity: DecodedFormatValue<"client_activity"> | null;
  /** `client.cellHeight` reads `#{client_cell_height}`. */
  declare readonly cellHeight: DecodedFormatValue<"client_cell_height"> | null;
  /** `client.cellWidth` reads `#{client_cell_width}`. */
  declare readonly cellWidth: DecodedFormatValue<"client_cell_width"> | null;
  /** `client.controlMode` reads `#{client_control_mode}`. */
  declare readonly controlMode: DecodedFormatValue<"client_control_mode"> | null;
  /** `client.created` reads `#{client_created}`. */
  declare readonly created: DecodedFormatValue<"client_created"> | null;
  /** `client.discarded` reads `#{client_discarded}`. */
  declare readonly discarded: DecodedFormatValue<"client_discarded"> | null;
  /** `client.flags` reads `#{client_flags}`. */
  declare readonly flags: DecodedFormatValue<"client_flags"> | null;
  /** `client.height` reads `#{client_height}`. */
  declare readonly height: DecodedFormatValue<"client_height"> | null;
  /** `client.keyTable` reads `#{client_key_table}`. */
  declare readonly keyTable: DecodedFormatValue<"client_key_table"> | null;
  /** `client.lastSession` reads `#{client_last_session}`. */
  declare readonly lastSession: DecodedFormatValue<"client_last_session"> | null;
  /** `client.modeFormat` reads `#{client_mode_format}`. */
  declare readonly modeFormat: DecodedFormatValue<"client_mode_format"> | null;
  /** `client.name` reads `#{client_name}`. */
  declare readonly name: DecodedFormatValue<"client_name">;
  /** `client.clientPid` reads `#{client_pid}`. */
  declare readonly clientPid: DecodedFormatValue<"client_pid"> | null;
  /** `client.prefix` reads `#{client_prefix}`. */
  declare readonly prefix: DecodedFormatValue<"client_prefix"> | null;
  /** `client.readonly` reads `#{client_readonly}`. */
  declare readonly readonly: DecodedFormatValue<"client_readonly"> | null;
  /** `client.clientSession` reads `#{client_session}`. */
  declare readonly clientSession: DecodedFormatValue<"client_session"> | null;
  /** `client.termfeatures` reads `#{client_termfeatures}`. */
  declare readonly termfeatures: DecodedFormatValue<"client_termfeatures"> | null;
  /** `client.termname` reads `#{client_termname}`. */
  declare readonly termname: DecodedFormatValue<"client_termname"> | null;
  /** `client.termtype` reads `#{client_termtype}`. */
  declare readonly termtype: DecodedFormatValue<"client_termtype"> | null;
  /** `client.tty` reads `#{client_tty}`. */
  declare readonly tty: DecodedFormatValue<"client_tty"> | null;
  /** `client.clientUid` reads `#{client_uid}`. */
  declare readonly clientUid: DecodedFormatValue<"client_uid"> | null;
  /** `client.clientUser` reads `#{client_user}`. */
  declare readonly clientUser: DecodedFormatValue<"client_user"> | null;
  /** `client.utf8` reads `#{client_utf8}`. */
  declare readonly utf8: DecodedFormatValue<"client_utf8"> | null;
  /** `client.width` reads `#{client_width}`. */
  declare readonly width: DecodedFormatValue<"client_width"> | null;
  /** `client.written` reads `#{client_written}`. */
  declare readonly written: DecodedFormatValue<"client_written"> | null;
  /** `client.serverConfigFiles` reads `#{config_files}`. */
  declare readonly serverConfigFiles: DecodedFormatValue<"config_files"> | null;
  /** `client.line` reads `#{line}`. */
  declare readonly line: DecodedFormatValue<"line"> | null;
  /** `client.serverNextSessionId` reads `#{next_session_id}`. */
  declare readonly serverNextSessionId: DecodedFormatValue<"next_session_id"> | null;
  /** `client.serverPid` reads `#{pid}`. */
  declare readonly serverPid: DecodedFormatValue<"pid"> | null;
  /** `client.serverSocketPath` reads `#{socket_path}`. */
  declare readonly serverSocketPath: DecodedFormatValue<"socket_path"> | null;
  /** `client.serverStartTime` reads `#{start_time}`. */
  declare readonly serverStartTime: DecodedFormatValue<"start_time"> | null;
  /** `client.serverUid` reads `#{uid}`. */
  declare readonly serverUid: DecodedFormatValue<"uid"> | null;
  /** `client.serverUser` reads `#{user}`. */
  declare readonly serverUser: DecodedFormatValue<"user"> | null;
  /** `client.serverVersion` reads `#{version}`. */
  declare readonly serverVersion: DecodedFormatValue<"version"> | null;
  // </libtmux-generated-fields>
}

installLiveHandlePrototype(Client.prototype, CLIENT_ALIASES);
