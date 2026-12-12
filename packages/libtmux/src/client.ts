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
import type { AliasedFields, ClientAliasMap, RowWithIdentities } from "./field_types.js";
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
// eslint-disable-next-line typescript/no-unsafe-declaration-merging -- CompleteFormatRow declaration merging exposes the frozen scalar snapshot on the nominal handle.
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
}

/**
 * The tmux format fields a client handle is built from, by tmux's own names.
 *
 * Read through `format` when the aliased property names on the handle are not
 * what a caller wants — a field tmux added in a later version has a token
 * here whether or not this library has given it a name.
 */
type ClientRow = RowWithIdentities<"client_name">;

export interface Client extends AliasedFields<ClientRow, ClientAliasMap> {
  /**
   * How this handle renders in a log line, a template literal, or an error.
   *
   * Installed with the rest of the live-handle prototype, and declared here so
   * the emitted types advertise it and a caller's own lint does not report the
   * default `[object Object]`.
   */
  toString(): string;
  /** The raw tmux format row, addressed by tmux's own token names. */
  readonly format: ClientRow;
}

installLiveHandlePrototype(Client.prototype, CLIENT_ALIASES);
