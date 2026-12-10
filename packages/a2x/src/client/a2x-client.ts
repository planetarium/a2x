/**
 * A2XClient — Client for communicating with remote A2A agents.
 *
 * Supports v0.3 JSON-RPC plus v1.0 JSON-RPC and HTTP+JSON with
 * protocol and binding selection driven by the AgentCard.
 */

import type { LocalAccount } from 'viem';
import type { AgentCardV03, AgentCardV10 } from '../types/agent-card.js';
import type { Task } from '../types/task.js';
import type {
  TaskStatusUpdateEvent,
  TaskArtifactUpdateEvent,
} from '../types/task.js';
import type {
  SendMessageParams,
  TaskPushNotificationConfig,
  ListTasksParams,
  ListTasksResult,
} from '../types/jsonrpc.js';
import type { JSONRPCResponse } from '../types/jsonrpc.js';
import { A2A_METHODS } from '../types/jsonrpc.js';
import type { A2AError } from '../types/errors.js';
import {
  TaskNotFoundError,
  TaskNotCancelableError,
  InternalError,
  InvalidParamsError,
  InvalidRequestError,
  MethodNotFoundError,
  JSONParseError,
  PushNotificationNotSupportedError,
  UnsupportedOperationError,
  ContentTypeNotSupportedError,
  InvalidAgentResponseError,
  AuthenticatedExtendedCardNotConfiguredError,
  VersionNotSupportedError,
  A2A_ERROR_CODES,
} from '../types/errors.js';
import { TaskState } from '../types/task.js';
import { ROLE_TO_V10 } from '../types/common.js';
import type { ResolvedAgentCard } from './agent-card-resolver.js';
import {
  resolveAgentCard,
  detectProtocolVersion,
  selectAgentInterface,
} from './agent-card-resolver.js';
import { getResponseParser, parseSendMessageResult } from './response-parser.js';
import type { ResponseParser } from './response-parser.js';
import { parseSSEStream } from './sse-parser.js';
import type { AuthProvider } from './auth-provider.js';
import {
  authProviderInvocation,
  type AuthProviderInvocation,
} from './auth-provider-context.js';
import type { AuthScheme, AuthRequestContext } from './auth-scheme.js';
import type { A2ATransport, A2XClientTransport } from './client-transport.js';
import {
  A2A_TRANSPORTS,
  HttpJsonClientTransport,
  JsonRpcClientTransport,
} from './client-transport.js';
import { normalizeRequirements } from './auth-normalizer.js';
import {
  X402_EXTENSION_URI,
  X402_FOUNDATION_EXTENSION_URI,
  X402_METADATA_KEYS,
} from '../x402/constants.js';
import {
  detectX402Version,
  type X402Version,
} from '../x402/versions.js';
import {
  defaultSelect,
  signX402Payment,
  rejectX402Payment,
  getX402PaymentRequirements,
  getX402Receipts,
  type SignedX402Payment,
  type X402BatchSettlementOptions,
  type X402UptoOptions,
} from '../x402/client.js';
import {
  acquireBatchAttemptLock,
  X402BatchAttempt,
} from '../x402/batch-attempt.js';
import {
  X402PaymentFailedError,
  X402PaymentRequiredError,
  X402ReconciliationError,
} from '../x402/errors.js';
import type {
  X402PaymentRequirements,
  X402PaymentRequiredResponse,
} from '../x402/types.js';

function normalizeHeaderBag(
  headers: Record<string, string>,
): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  const casing = new Map<string, string>();
  const cookieValues: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'cookie') {
      if (value) cookieValues.push(value);
      continue;
    }
    const previous = casing.get(lower);
    if (previous !== undefined) delete result[previous];
    casing.set(lower, name);
    Object.defineProperty(result, name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (cookieValues.length > 0) {
    Object.defineProperty(result, 'Cookie', {
      value: cookieValues.join('; '),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

function replaceHeaderBag(
  target: Record<string, string>,
  source: Record<string, string>,
): void {
  for (const name of Object.keys(target)) delete target[name];
  for (const [name, value] of Object.entries(source)) {
    Object.defineProperty(target, name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function getHeaderValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  const entry = Object.entries(headers).find(
    ([candidate]) => candidate.toLowerCase() === lower,
  );
  return entry?.[1];
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `string:${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return `boolean:${value}`;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `number:${value}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('Value is not JSON-compatible');
}

function requirementFingerprint(
  requirement: X402PaymentRequirements,
): string | undefined {
  try {
    return canonicalJson(requirement);
  } catch {
    return undefined;
  }
}

// ─── Types ───

/**
 * a2a-x402 client options. When supplied to `A2XClientOptions.x402`,
 * `A2XClient` transparently runs the Standalone Flow: when the agent
 * returns `payment-required`, the client signs one of the merchant's
 * `accepts[]` requirements and resubmits with the signed payload, then
 * surfaces only the final task to the caller.
 *
 * The client signs whichever version the agent emits — see
 * `specification/x402-transport-a2a-v1.md` and `-v2.md`.
 */
export interface A2XClientX402Options {
  /** viem LocalAccount used to sign EIP-3009 authorizations. */
  signer: LocalAccount;
  /**
   * Maximum atomic units the client is willing to authorize per
   * requirement. Default: no cap.
   *
   * Always enforced — any requirement whose V1 `maxAmountRequired` or V2
   * `amount` exceeds this is filtered out before the selector runs, so a
   * custom `selectRequirement` only sees the affordable subset. Missing or
   * mixed version-specific amount fields are also filtered out. If nothing
   * remains, signing throws `X402NoSupportedRequirementError`.
   *
   * For `batch-settlement` the cap applies to the **deposit**, not just the
   * request amount: paying one call there authorizes `depositMultiplier x`
   * the price (5x by default), and a cap that only bounded the per-call
   * amount would let a wallet capped at 1 USDC authorize 5. The request amount
   * is filtered before selection like every other scheme; after the scheme
   * reads channel storage, any deposit it actually sizes (including one a
   * `depositStrategy` returned) is checked again before signing. A funded
   * channel that needs only a voucher therefore remains payable, while a new
   * deposit above the cap throws rather than silently authorizing.
   * This is a per-selection or per-deposit limit, not an aggregate wallet
   * budget across calls.
   */
  maxAmount?: bigint;
  /**
   * Custom predicate to pick a requirement out of the merchant's
   * `accepts[]` (already filtered by `maxAmount` if set). Default: the first
   * EVM `scheme === 'exact'` option (see `allowUpto`).
   *
   * The callback receives detached copies. Return one supplied entry, an
   * unchanged structural copy of one, or `undefined`. The client maps the
   * result to a private, pristine snapshot, so reordering or mutation cannot
   * alter what is signed.
   */
  selectRequirement?: (
    requirements: X402PaymentRequirements[],
  ) => X402PaymentRequirements | undefined;
  /**
   * Let the default selector fall back to a CAIP-2 EVM `upto` (usage-based)
   * offer when the merchant advertises no affordable `exact` one — `upto` is
   * an x402 V2 scheme, so V1 (bare-name) offers are never eligible.
   * Default `false`.
   *
   * Opt-in because an `upto` signature authorizes the merchant to draw
   * anything up to `amount`, not that exact amount — a broader consent than
   * the wallet gave by setting `maxAmount`. `maxAmount` still applies (it
   * bounds the authorized maximum), and a payable `exact` offer always wins.
   *
   * Ignored when `selectRequirement` is supplied.
   */
  allowUpto?: boolean;
  /**
   * RPC configuration for the `upto` payer — one config for every EVM
   * network, or keyed by numeric chain id. Only consulted when an `upto`
   * offer is actually signed, and only needed when the merchant advertises
   * gas-sponsored Permit2 approval (`eip2612GasSponsoring` /
   * `erc20ApprovalGasSponsoring`): those extensions must read the signer's
   * on-chain Permit2 allowance, which a plain `LocalAccount` cannot do.
   * Without it the extension payloads are skipped and a merchant that
   * requires an allowance rejects with `permit2_allowance_required`. The SDK
   * never defaults this — supplying an RPC endpoint is the caller's call.
   */
  upto?: X402UptoOptions;
  /**
   * Channel storage and deposit policy for the `batch-settlement` scheme,
   * which pays out of a pre-funded on-chain channel instead of settling each
   * call. Supplying it registers the scheme (it cannot be constructed from a
   * signer alone) and makes the client reconcile each task's receipts back
   * into `storage` — the step that advances the payer's cumulative voucher.
   * Complete batch attempts sharing one storage object are serialized in this
   * process so concurrent calls cannot sign from the same pre-payment state.
   *
   * See `X402BatchSettlementOptions`: `storage` must be durable.
   */
  batchSettlement?: X402BatchSettlementOptions;
  /**
   * Let the default selector fall back to a CAIP-2 EVM `batch-settlement`
   * offer when the merchant advertises no affordable `exact` or (under
   * `allowUpto`) `upto` one. Default `false`, and ignored unless
   * `batchSettlement` is configured.
   *
   * Its own flag rather than part of `allowUpto` because funding a channel is
   * a prepayment made before any service is rendered, not a wider draw on an
   * authorization. `maxAmount` bounds the **deposit** here, not just the
   * per-request amount — see its own docs.
   *
   * Ignored when `selectRequirement` is supplied.
   */
  allowBatchSettlement?: boolean;
  /**
   * Called instead of throwing from the attempt whose settled
   * `batch-settlement` receipt could not be folded back into channel storage.
   * Concurrent attempts already queued on the same storage object are still
   * rejected with that error before signing; absorbing the originating error
   * cannot make their stale storage snapshot safe to use.
   *
   * Without a handler the SDK throws `X402ReconciliationError`, which carries
   * the merchant's terminal task when one arrived. A transport, parsing, or
   * premature stream-end failure instead uses `reason: 'ambiguous-response'`:
   * the merchant may hold the voucher even though no task came back. That
   * default is deliberate: a lost receipt leaves the channel desynced with no
   * self-heal path, so the next call is rejected for a cumulative mismatch or
   * opens a **fresh on-chain deposit**, and an operator who is never told
   * cannot quarantine the channel first.
   *
   * Supply this to record the failure and continue — e.g. page an operator and
   * mark the channel unusable — rather than surfacing it to the caller.
   */
  onReconcileError?: (
    error: X402ReconciliationError,
  ) => void | Promise<void>;
  /**
   * Hook invoked after the merchant publishes `payment-required` and
   * before the client signs. Useful for prompting the user to confirm,
   * declining the challenge, or recording the prompt for audit.
   * The hook receives a detached snapshot; mutating it never changes the
   * requirement later selected or signed.
   *
   * Return value semantics:
   *  - `void` / `undefined` / `true` — proceed: sign and resubmit (default).
   *  - `false` — decline: send `x402.payment.status: payment-rejected`
   *    on the same task per a2a-x402 v0.2 §5.4.2 / §7.1, then return
   *    the merchant's terminal task to the caller. The merchant sees the
   *    decline; the caller does not have to construct the rejection
   *    message itself.
   *
   * Throw to abort *locally* without telling the merchant — the caller
   * observes the unmodified `payment-required` task (blocking) or a
   * stream that closes after the `payment-required` event (streaming).
   * Use `false` instead when you want the merchant's task to terminate
   * cleanly rather than be left stranded in `input-required`.
   */
  onPaymentRequired?: (
    required: X402PaymentRequiredResponse,
  ) => void | boolean | Promise<void | boolean>;
  /**
   * Maximum number of *additional* sign+resubmit attempts after the
   * first one when the merchant runs `retryOnFailure: true` and re-issues
   * `payment-required` on the same task (a2a-x402 v0.2 §9; see also the
   * server-side `retryOnFailure` in `X402PaymentExecutor`).
   *
   * Default `0` — the SDK signs once and surfaces whatever comes back.
   * Set to `1` or more to opt into automatic retries; the dance bails
   * out when the merchant returns a terminal state (`completed` /
   * `failed`) or when the budget is exhausted (in which case the most
   * recent retry-required task is returned to the caller).
   *
   * Each retry signs a fresh authorization with a fresh nonce, so this
   * is the right knob for failures the wallet can recover from on its
   * own (network blip, transient nonce reuse) — anything that needs
   * user interaction (top-up, wallet switch) should still surface.
   * A `batch-settlement` attempt is never retried after its matching success
   * receipt has been applied, even if that response also asks for payment
   * again. A status marker without a complete payment-required envelope is
   * ambiguous and quarantines the outstanding channel instead of clearing it.
   */
  maxRetries?: number;
}

export interface A2XClientOptions {
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string>;
  authProvider?: AuthProvider;
  /**
   * Ordered protocol bindings to negotiate from a v1.0 AgentCard.
   * Defaults to JSON-RPC first, then HTTP+JSON. v0.3 remains JSON-RPC-only.
   */
  preferredTransports?: readonly A2ATransport[];
  /**
   * A2A extension URIs the client wants to activate. Emitted on every
   * request in the protocol-version-appropriate activation header:
   * `X-A2A-Extensions` for v0.3 or `A2A-Extensions` for v1.0.
   *
   * You can also register extensions at runtime via `registerExtension()`.
   *
   * When `x402` is supplied below, `X402_EXTENSION_URI` is added here
   * automatically — there's no need to list it manually.
   */
  extensions?: string[];
  /**
   * Enables transparent a2a-x402 payment handling. Omit when calling
   * agents that don't gate on x402; the client behaves as a plain A2A
   * client in that case.
   */
  x402?: A2XClientX402Options;
}

// ─── Error Code → Error Class Mapping ───

const ERROR_CODE_MAP: Record<number, new (message?: string, data?: unknown) => A2AError> = {
  [A2A_ERROR_CODES.JSON_PARSE_ERROR]: JSONParseError,
  [A2A_ERROR_CODES.INVALID_REQUEST]: InvalidRequestError,
  [A2A_ERROR_CODES.METHOD_NOT_FOUND]: MethodNotFoundError,
  [A2A_ERROR_CODES.INVALID_PARAMS]: InvalidParamsError,
  [A2A_ERROR_CODES.INTERNAL_ERROR]: InternalError,
  [A2A_ERROR_CODES.TASK_NOT_FOUND]: TaskNotFoundError,
  [A2A_ERROR_CODES.TASK_NOT_CANCELABLE]: TaskNotCancelableError,
  [A2A_ERROR_CODES.PUSH_NOTIFICATION_NOT_SUPPORTED]: PushNotificationNotSupportedError,
  [A2A_ERROR_CODES.UNSUPPORTED_OPERATION]: UnsupportedOperationError,
  [A2A_ERROR_CODES.CONTENT_TYPE_NOT_SUPPORTED]: ContentTypeNotSupportedError,
  [A2A_ERROR_CODES.INVALID_AGENT_RESPONSE]: InvalidAgentResponseError,
  [A2A_ERROR_CODES.AUTHENTICATED_EXTENDED_CARD_NOT_CONFIGURED]: AuthenticatedExtendedCardNotConfiguredError,
  [A2A_ERROR_CODES.VERSION_NOT_SUPPORTED]: VersionNotSupportedError,
};

interface SignedX402Attempt {
  payment: SignedX402Payment;
  /**
   * Present when the payment signed a `batch-settlement` voucher. Owns the
   * full-attempt lease and the single idempotent resolution every response
   * exit funnels into — see `X402BatchAttempt`.
   */
  batch?: X402BatchAttempt;
}

// ─── v0.3 Request Formatting ───

/**
 * Convert internal Part format to v0.3 wire format.
 *
 * v0.3 TextPart: { kind: "text", text: "..." }
 * v0.3 FilePart: { kind: "file", file: { uri?, bytes?, mimeType?, name? } }
 * v0.3 DataPart: { kind: "data", data: {...} }
 */
function formatPartToV03(part: Record<string, unknown>): Record<string, unknown> {
  // TextPart
  if ('text' in part) {
    const result: Record<string, unknown> = { kind: 'text', text: part.text };
    if (part.metadata) result.metadata = part.metadata;
    return result;
  }

  // DataPart
  if ('data' in part) {
    const result: Record<string, unknown> = { kind: 'data', data: part.data };
    if (part.metadata) result.metadata = part.metadata;
    return result;
  }

  // FilePart: flatten → nested { file: { uri/bytes, mimeType, name } }
  if ('raw' in part || 'url' in part) {
    const file: Record<string, unknown> = {};
    if (part.raw) file.bytes = part.raw;
    if (part.url) file.uri = part.url;
    if (part.mediaType) file.mimeType = part.mediaType;
    if (part.filename) file.name = part.filename;

    const result: Record<string, unknown> = { kind: 'file', file };
    if (part.metadata) result.metadata = part.metadata;
    return result;
  }

  // Unknown part — pass through with kind
  if (!part.kind) part.kind = 'text';
  return part;
}

/**
 * Copy an auth scheme without sharing its mutable credential slot.
 *
 * AuthProvider.refresh() is allowed to update schemes with setCredential().
 * Give it snapshots so those writes cannot become visible to requests before
 * the refresh succeeds. Property descriptors preserve each scheme's prototype
 * and configuration without coupling this boundary to every constructor.
 */
function snapshotAuthSchemes(schemes: AuthScheme[]): AuthScheme[] {
  return schemes.map((scheme) => Object.create(
    Object.getPrototypeOf(scheme) as object,
    Object.getOwnPropertyDescriptors(scheme),
  ) as AuthScheme);
}

// JavaScript callers can omit the ID. Allocate it once per logical send so
// an authentication retry reuses the original message identity.
function withMessageId(params: SendMessageParams): SendMessageParams {
  if (params.message.messageId) return params;
  return {
    ...params,
    message: { ...params.message, messageId: globalThis.crypto.randomUUID() },
  };
}

// ─── A2XClient ───

export class A2XClient {
  private readonly _urlOrCard: string | AgentCardV03 | AgentCardV10;
  private readonly _fetchImpl: typeof globalThis.fetch;
  private readonly _headers: Record<string, string>;
  private readonly _authProvider?: AuthProvider;
  private readonly _extensions: Set<string>;
  private readonly _x402?: A2XClientX402Options;
  private readonly _preferredTransports: readonly A2ATransport[];
  private _resolved: ResolvedAgentCard | null = null;
  private _parser: ResponseParser | null = null;
  private _endpointUrl: string | null = null;
  private _tenant: string | undefined;
  private _transport: A2XClientTransport | null = null;
  private _resolvedSchemes?: AuthScheme[];
  private _resolutionPromise?: Promise<void>;
  private _authInitializationPromise?: Promise<void>;
  private _authRefreshPromise?: Promise<boolean>;
  private _authGeneration = 0;

  constructor(
    urlOrAgentCard: string | AgentCardV03 | AgentCardV10,
    options?: A2XClientOptions,
  ) {
    this._urlOrCard = urlOrAgentCard;
    this._fetchImpl = options?.fetch ?? globalThis.fetch;
    this._headers = options?.headers ?? {};
    this._authProvider = options?.authProvider;
    this._extensions = new Set(options?.extensions ?? []);
    this._x402 = options?.x402;
    this._preferredTransports = options?.preferredTransports ?? [
      A2A_TRANSPORTS.JSONRPC,
      A2A_TRANSPORTS.HTTP_JSON,
    ];
    if (this._x402 && !this._extensions.has(X402_EXTENSION_URI)) {
      // Auto-register so callers don't have to activate x402 manually — but
      // only when the caller didn't already register it explicitly, so a
      // deliberate V1-only declaration is not later dropped by the card-based
      // upgrade.
      this._extensions.add(X402_EXTENSION_URI);
      this._x402UriAutoSeeded = true;
    }
  }

  /** True when the constructor seeded the v0.2 URI itself (vs. the caller). */
  private _x402UriAutoSeeded = false;

  /**
   * Register an A2A extension URI to be included in the activation header on
   * subsequent requests. Uses `X-A2A-Extensions` for v0.3 and
   * `A2A-Extensions` for v1.0. Idempotent.
   */
  registerExtension(uri: string): void {
    this._extensions.add(uri);
  }

  /** Read-only view of currently activated extension URIs. */
  get activatedExtensions(): readonly string[] {
    return [...this._extensions];
  }

  // ─── Public Methods ───

  /**
   * Send a message and wait for the complete response.
   * Dispatches through the protocol binding selected from the AgentCard.
   *
   * When `options.x402` is set on this client and the agent responds with
   * `payment-required`, the dance is run transparently — the returned
   * task is the final settled task.
   */
  async sendMessage(params: SendMessageParams): Promise<Task> {
    this._assertNotAuthProviderReentry();
    params = withMessageId(params);
    const first = await this._sendMessageOnce(params);
    if (!this._x402) return first;
    if (first.status.state !== 'input-required') return first;
    if (!getX402PaymentRequirements(first)) return first;

    const maxRetries = this._x402.maxRetries ?? 0;
    let task = first;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const required = getX402PaymentRequirements(task);
      if (!required) break;

      const decision = await this._x402.onPaymentRequired?.(
        structuredClone(required),
      );

      if (decision === false) {
        return this._sendMessageOnce(this._buildRejectFollowup(params, task));
      }

      const signedAttempt = await this._signX402(task);
      const { payment: signed, batch } = signedAttempt;
      try {
        // False until the request body is handed to the transport. Building
        // and serializing the follow-up (`_formatParams` deep-clones via
        // JSON.stringify before fetch ever runs) can fail with the voucher
        // still inside this process — that is a clean release, not a
        // quarantine, or a healthy channel gets blocked over a local bug.
        let submitted = false;
        try {
          task = await this._sendMessageOnce(
            this._buildSubmitFollowup(params, task, signed.metadata),
            async () => {
              // Durable before in-memory: a process that dies mid-flight
              // must leave the submitted-attempt record behind, or a restart
              // signs a second deposit. A failed write aborts before fetch.
              await batch?.markSubmitted();
              submitted = true;
            },
          );
        } catch (cause) {
          if (submitted) {
            // Submission may already have reached the merchant before
            // transport, JSON parsing, or response validation failed. The
            // signed voucher is therefore potentially spendable even though
            // no task came back.
            await batch?.close({ cause });
          } else {
            batch?.dispose();
          }
          // A handler may deliberately absorb the quarantine error. Preserve
          // the original request failure in that case.
          throw cause;
        }
        // Per attempt, not once after the loop: under `retryOnFailure` an
        // intermediate attempt can settle before a later one re-prompts, and
        // that receipt is state the payer must record either way. Bound to the
        // channel and storage *this attempt* signed against.
        const reconciled = batch
          ? await batch.observe(task.status.message?.metadata, task)
          : false;

        // Server may re-issue payment-required when running with
        // retryOnFailure (a2a-x402 v0.2 §9). Loop within the budget; once
        // exhausted (or on any non-payment-required terminal), fall through
        // to the receipt-scan decision. A matching batch receipt wins over a
        // contradictory retry prompt: that voucher was accepted and signing
        // again would authorize the same call twice. Non-batch retries retain
        // their existing behavior because they have no binding.
        if (
          !reconciled &&
          task.status.state === 'input-required' &&
          getX402PaymentRequirements(task)
        ) {
          await batch?.acceptRetry();
          continue;
        }
        if (batch && !reconciled) {
          // A non-blocking unary response can legitimately be intermediate, but
          // returning it ends the only exchange that still owns this binding.
          // Without a receipt or explicit retry prompt, the merchant may retain
          // the voucher, so the channel must be quarantined before the binding
          // falls out of scope.
          await batch.close({ task });
        }
        break;
      } finally {
        // The lease starts before signing and spans submission plus every
        // reconcile/quarantine exit; this release is the no-op backstop for
        // exits that resolved the attempt above, and the clean release for a
        // follow-up that could not even be built.
        batch?.dispose();
      }
    }

    this._throwIfX402Failure(task);
    return task;
  }

  /**
   * Send a message and stream the response via SSE.
   * Dispatches through the protocol binding selected from the AgentCard.
   *
   * When `options.x402` is set on this client and the first stream emits
   * `payment-required`, the dance runs transparently: that event is
   * yielded to the caller, the first stream is abandoned, and the
   * follow-up stream's events (`payment-verified` → `working` →
   * artifacts → `payment-completed`) are yielded on the same generator.
   */
  async *sendMessageStream(
    params: SendMessageParams,
    signal?: AbortSignal,
  ): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    this._assertNotAuthProviderReentry();
    params = withMessageId(params);
    if (!this._x402) {
      yield* this._sendMessageStreamOnce(params, signal);
      return;
    }

    let currentParams = params;
    // First sign attempt + N additional retries on `retryOnFailure`
    // re-prompts (a2a-x402 v0.2 §9). Default 0 retries → exactly one
    // sign+resubmit, matching the long-standing client behavior.
    let signsRemaining = (this._x402.maxRetries ?? 0) + 1;
    // The in-flight batch attempt this exchange signed a voucher for, or
    // undefined if it never paid with that scheme. Cleared the moment the
    // attempt resolves, so the close paths below can call `close()`
    // unconditionally on whatever is left.
    let batch: X402BatchAttempt | undefined;

    while (true) {
      let pendingTask: Task | undefined;
      // This belongs to the whole response stream, not one event. A merchant
      // may emit the success receipt and a contradictory retry prompt in two
      // separate events; once the signed voucher is settled, no later event
      // in this response may authorize the same work again.
      let batchAttemptResolved = false;
      // False until this response's request body is handed to the transport.
      // Formatting/serializing it happens before fetch, so a failure there
      // leaves the voucher inside this process — a clean release, not a
      // quarantine.
      let submitted = false;
      try {
        for await (const event of this._sendMessageStreamOnce(
          currentParams,
          signal,
          async () => {
            // Durable before in-memory — see the blocking path.
            await batch?.markSubmitted();
            submitted = true;
          },
        )) {
          let eventTask: Task | undefined;
          // Reconcile BEFORE the yield, not after. The receipt rides the final
          // status event, and the idiomatic consumer breaks out of its loop on
          // exactly that event — which calls this generator's `return()` at the
          // suspended `yield`, so nothing after it ever runs. Losing the receipt
          // there costs the payer a second real deposit on the next call.
          if ('status' in event) {
            // Reconstruct the task from the event so a failure here still hands
            // the caller the result it paid for on `X402ReconciliationError` —
            // this runs before the yield, so throwing means the consumer never
            // sees the terminal event itself. `observe` quarantines and
            // releases before it throws; the catch below rethrows without
            // reporting a second time.
            eventTask = {
              id: event.taskId,
              contextId: event.contextId,
              status: event.status,
            } as Task;
            if (batch) {
              const reconciled = await batch.observe(
                event.status?.message?.metadata as
                  | Record<string, unknown>
                  | undefined,
                eventTask,
              );
              if (reconciled) {
                batch = undefined;
                batchAttemptResolved = true;
              }
            }
          }

          if (
            !batchAttemptResolved &&
            eventTask?.status.state === 'input-required' &&
            getX402PaymentRequirements(eventTask)
          ) {
            pendingTask = structuredClone(eventTask);
            // A valid retry prompt proves the previous voucher was rejected.
            // Clear before yielding so consumer-driven iterator close cannot
            // mistake this safe exit for an ambiguous response.
            await batch?.acceptRetry();
            batch = undefined;
          }

          yield event;
          if (pendingTask) {
            // A caller commonly aborts in response to the payment prompt and
            // then lets `for await` request the next item. Stop at that resumed
            // yield boundary before approval or signing begins.
            signal?.throwIfAborted();
            break;
          }
        }
      } catch (cause) {
        // `observe` already surfaced (and released) an unsafe channel. Do
        // not let the generator's close path report it a second time.
        if (cause instanceof X402ReconciliationError) {
          batch = undefined;
          throw cause;
        }
        const attempt = batch;
        batch = undefined;
        if (submitted) {
          await attempt?.close({ cause });
        } else {
          attempt?.dispose();
        }
        throw cause;
      } finally {
        // `AsyncGenerator.return()` skips everything after the suspended
        // `yield`, but still runs this block. Keep the attempt alive until
        // this point so consumer-driven close is treated like any other
        // ambiguous end to a response.
        const attempt = batch;
        batch = undefined;
        if (attempt) {
          if (submitted) {
            await attempt.close({});
          } else {
            attempt.dispose();
          }
        }
      }

      if (!pendingTask) return;

      const required = getX402PaymentRequirements(pendingTask);
      if (!required) return;

      signal?.throwIfAborted();
      const decision = await this._x402.onPaymentRequired?.(
        structuredClone(required),
      );
      // Approval hooks may wait for user input. Cancellation during that wait
      // must not proceed into signing once the hook resolves.
      signal?.throwIfAborted();
      if (decision === false) {
        // Decline cleanly: surface the rejection follow-up's events to
        // the caller (typically a single `failed` + payment-rejected
        // status update from the merchant).
        yield* this._sendMessageStreamOnce(
          this._buildRejectFollowup(params, pendingTask),
          signal,
        );
        return;
      }

      if (signsRemaining <= 0) return;
      signsRemaining -= 1;

      const signedAttempt = await this._signX402(pendingTask);
      const { payment: signed } = signedAttempt;
      // Assigned, never merged: under `retryOnFailure` a later attempt can
      // select a different scheme, and carrying a stale batch attempt forward
      // would test that attempt's `exact` receipt against it and report a
      // successful payment as unreconciled. A non-batch payload correctly
      // clears this to `undefined`.
      batch = signedAttempt.batch;
      try {
        currentParams = this._buildSubmitFollowup(
          params,
          pendingTask,
          signed.metadata,
        );
      } catch (cause) {
        // Nothing was submitted, so the lease is released clean.
        batch?.dispose();
        batch = undefined;
        throw cause;
      }
    }
  }

  private async _sendMessageOnce(
    params: SendMessageParams,
    onTransport?: () => void | Promise<void>,
  ): Promise<Task> {
    await this._ensureResolved();
    await this._ensureAuthenticated();
    let authGeneration = this._authGeneration;
    const formatted = this._formatParams(params);
    const result = await this._callTransport(
      A2A_METHODS.SEND_MESSAGE,
      formatted,
      onTransport,
      (generation) => { authGeneration = generation; },
    );
    const task = parseSendMessageResult(result, this._resolved!.version);
    // Spec a2a-v0.3 §TaskState / a2a-v1.0 §TASK_STATE_AUTH_REQUIRED:
    // an auth failure surfaces as a Task in `auth-required` state.
    // Refresh credentials once and retry; the same condition on the
    // second response is propagated to the caller as-is.
    if (task.status.state !== TaskState.AUTH_REQUIRED) return task;
    if (!(await this._refreshAuth(authGeneration))) return task;
    const retryResult = await this._callTransport(
      A2A_METHODS.SEND_MESSAGE,
      formatted,
      onTransport,
    );
    return parseSendMessageResult(retryResult, this._resolved!.version);
  }

  private async *_sendMessageStreamOnce(
    params: SendMessageParams,
    signal?: AbortSignal,
    onTransport?: () => void | Promise<void>,
  ): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    await this._ensureResolved();
    await this._ensureAuthenticated();
    yield* this._streamWithAuthRetry(params, signal, false, onTransport);
  }

  private async *_streamWithAuthRetry(
    params: SendMessageParams,
    signal: AbortSignal | undefined,
    isRetry: boolean,
    onTransport?: () => void | Promise<void>,
  ): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    const formatted = this._formatParams(params);
    const headers = this._buildHeaders({ Accept: 'text/event-stream' });
    const url = new URL(this._endpointUrl!);

    this._applyAuth(
      { headers, url },
      [
        'Content-Type',
        'Accept',
        ...(this._resolved?.version === '1.0' ? ['A2A-Version'] : []),
        ...(this._extensions.size > 0
          ? [this._extensionHeaderName()]
          : []),
      ],
    );
    const authGeneration = this._authGeneration;

    // An already-aborted fetch cannot receive the serialized voucher. Check
    // before persisting batch submission so cancellation remains a clean,
    // recoverable pre-transport exit.
    signal?.throwIfAborted();
    const streamController = new AbortController();
    const transportSignal = signal
      ? AbortSignal.any([signal, streamController.signal])
      : streamController.signal;
    try {
      const response = await this._transport!.stream({
        method: A2A_METHODS.STREAM_MESSAGE,
        params: this._withServiceParams(formatted),
        endpointUrl: url.toString(),
        headers,
        signal: transportSignal,
        onTransport,
      });

      // A JSON-RPC server may return a unary error instead of SSE.
      // (e.g., unsupported operation, invalid params).
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) {
        const jsonRpcResponse = (await response.json()) as JSONRPCResponse;
        if ('error' in jsonRpcResponse && jsonRpcResponse.error) {
          const { code, message, data } = jsonRpcResponse.error;
          const ErrorClass = ERROR_CODE_MAP[code] ?? InternalError;
          throw new ErrorClass(message, data);
        }
        return;
      }

      // Buffer the first event so we can inspect for auth-required without
      // surfacing it to the caller before deciding to refresh+retry.
      const events = parseSSEStream(response, this._parser!);
      const firstResult = await events.next();
      if (firstResult.done) return;
      const firstEvent = firstResult.value;
      if (
        !isRetry &&
        'status' in firstEvent &&
        firstEvent.status?.state === TaskState.AUTH_REQUIRED &&
        this._authProvider?.refresh &&
        this._resolvedSchemes
      ) {
        // Close the rejected response before refreshing and opening another SSE
        // connection. parseSSEStream() cancels its reader on early return.
        await events.return(undefined);
        if (await this._refreshAuth(authGeneration)) {
          yield* this._streamWithAuthRetry(params, signal, true, onTransport);
          return;
        }
      }
      yield firstEvent;
      yield* events;
    } finally {
      streamController.abort();
    }
  }

  /**
   * Construct a follow-up `message/send` payload that resubmits the
   * caller's original message on the same task with the supplied x402
   * metadata block (signed payload or rejection marker).
   */
  private _buildSubmitFollowup(
    original: SendMessageParams,
    task: Task,
    x402Metadata: Record<string, unknown>,
  ): SendMessageParams {
    return {
      ...original,
      message: {
        ...original.message,
        messageId: globalThis.crypto.randomUUID(),
        taskId: task.id,
        contextId: task.contextId,
        metadata: {
          ...(original.message.metadata ?? {}),
          ...x402Metadata,
        },
      },
    };
  }

  private _buildRejectFollowup(
    original: SendMessageParams,
    task: Task,
  ): SendMessageParams {
    return this._buildSubmitFollowup(original, task, rejectX402Payment(task).metadata);
  }

  /**
   * Decide on the *latest* receipt + final task state, not "any historical
   * failure". The receipts array is the complete history per spec §7, so
   * a successful retry on a task that previously failed must still be
   * surfaced as success (issue #143). Conversely, a task that ends in
   * `failed` with the most recent receipt unsuccessful is a terminal
   * payment failure and should throw.
   */
  private _throwIfX402Failure(task: Task): void {
    if (task.status.state !== 'failed') return;
    const receipts = getX402Receipts(task);
    const latest = receipts[receipts.length - 1];
    if (!latest || latest.success) return;
    const errorCode =
      ((task.status.message?.metadata as Record<string, unknown> | undefined)?.[
        X402_METADATA_KEYS.ERROR
      ] as string | undefined) ?? 'UNKNOWN';
    throw new X402PaymentFailedError(
      latest.errorReason ?? 'Payment failed',
      errorCode,
      { transaction: latest.transaction, network: latest.network },
    );
  }

  private async _signX402(task: Task): Promise<SignedX402Attempt> {
    // Snapshot the mutable caller-owned configuration once for this attempt.
    // In particular, the storage that signing reads must be the same object
    // reconciliation later writes even if the caller swaps options while the
    // network request is in flight.
    const configured = this._x402!;
    const x402: A2XClientX402Options = {
      ...configured,
      ...(configured.batchSettlement !== undefined
        ? { batchSettlement: { ...configured.batchSettlement } }
        : {}),
      // Deep-cloned (unlike batchSettlement, whose storage must stay the
      // caller's live object): the per-chain-id shape nests `{ rpcUrl }`
      // records a shallow copy would still share with the caller.
      ...(configured.upto !== undefined
        ? { upto: structuredClone(configured.upto) }
        : {}),
    };
    const userSelect = x402.selectRequirement;
    const select = (
      reqs: X402PaymentRequirements[],
      version: X402Version,
    ): X402PaymentRequirements | undefined => {
      // Work from a private snapshot so no retained task/envelope reference
      // can change an offer after affordability policy has inspected it.
      const snapshot = structuredClone(reqs);
      // maxAmount is enforced first regardless of caller predicate, so a
      // user-provided selectRequirement only sees the affordable subset.
      const usable = snapshot.filter(
        (r) =>
          hasConsistentAmountShape(r, version) &&
          hasUsableBatchDepositPolicy(r, x402),
      );
      const affordable =
        x402.maxAmount === undefined
          ? usable
          : usable.filter((r) =>
              isWithinBudget(r, version, x402.maxAmount!),
            );
      if (userSelect) {
        // Map by object identity rather than array index. Selectors commonly
        // sort candidates in place, and that must not change which pristine
        // snapshot is signed.
        const selectedSnapshots = new Map<
          X402PaymentRequirements,
          X402PaymentRequirements
        >();
        const snapshotsByFingerprint = new Map<
          string,
          X402PaymentRequirements
        >();
        const choices = affordable.map((requirement) => {
          const choice = structuredClone(requirement);
          selectedSnapshots.set(choice, requirement);
          const fingerprint = requirementFingerprint(requirement);
          if (fingerprint !== undefined) {
            snapshotsByFingerprint.set(fingerprint, requirement);
          }
          return choice;
        });
        const chosen = userSelect(choices);
        if (!chosen) return undefined;
        const selected = selectedSnapshots.get(chosen);
        if (selected) return selected;
        const fingerprint = requirementFingerprint(chosen);
        return fingerprint === undefined
          ? undefined
          : snapshotsByFingerprint.get(fingerprint);
      }
      // Only auto-pick an option the EVM signer can fulfil, exact-first and
      // never `upto` / `batch-settlement` unless opted in — see defaultSelect
      // in x402/client.ts for the safety rationale. undefined surfaces as
      // X402NoSupportedRequirementError.
      return defaultSelect(affordable, {
        allowUpto: x402.allowUpto,
        allowBatchSettlement:
          x402.allowBatchSettlement && x402.batchSettlement !== undefined,
      });
    };
    const required = getX402PaymentRequirements(task);
    const version = required ? detectX402Version(required) : undefined;
    const selected =
      required && version
        ? select(required.accepts as X402PaymentRequirements[], version)
        : undefined;
    const batchSettlement = x402.batchSettlement;
    const release =
      selected?.scheme === 'batch-settlement' && batchSettlement !== undefined
        ? await acquireBatchAttemptLock(batchSettlement.storage)
        : undefined;

    try {
      const payment = await signX402Payment(task, {
        signer: x402.signer,
        // Selection already ran before the batch lease was acquired. Reusing
        // that exact result avoids invoking a stateful caller predicate twice.
        selectRequirement: () => selected,
        ...(x402.upto !== undefined ? { upto: x402.upto } : {}),
        ...(batchSettlement !== undefined
          ? { batchSettlement: this._cappedBatchSettlement(x402) }
          : {}),
      });
      if (!release || !batchSettlement) return { payment };

      if (!payment.batch) {
        throw new X402PaymentRequiredError(
          'The selected batch-settlement signer returned a payload without a usable channel binding.',
        );
      }
      return {
        payment,
        batch: new X402BatchAttempt({
          binding: payment.batch,
          storage: batchSettlement.storage,
          release,
          onReconcileError: x402.onReconcileError,
          // The follow-up rides the same A2A task, so this id addresses the
          // settled receipt via tasks/get even when the exchange's response
          // is lost — the caller never observes it anywhere else.
          taskId: task.id,
        }),
      };
    } catch (cause) {
      release?.();
      throw cause;
    }
  }

  /**
   * `batchSettlement` with `maxAmount` enforced at the point the deposit is
   * actually sized.
   *
   * Only the scheme knows whether this request needs a deposit: it must derive
   * the channel id and read storage first. A static `depositMultiplier x
   * amount` filter would reject a funded channel even though the scheme emits
   * only a voucher there. The cap therefore lives at this sizing hook, which
   * runs only when the channel needs initial funding or a top-up.
   *
   * The guard wraps whatever strategy the caller supplied (or stands in for
   * one when they supplied none, which is where the peer's own
   * policy-computed amount lands) and refuses anything over the cap. It
   * preserves the strategy protocol exactly: `false` still skips the deposit,
   * and `undefined` still means "use the policy amount" — that value is
   * validated too, since it is the one that would be signed.
   */
  private _cappedBatchSettlement(
    x402: A2XClientX402Options,
  ): X402BatchSettlementOptions {
    const batchSettlement = x402.batchSettlement!;
    const maxAmount = x402.maxAmount;
    if (maxAmount === undefined) return batchSettlement;
    const inner = batchSettlement.depositStrategy;
    return {
      ...batchSettlement,
      depositStrategy: async (context) => {
        const result = inner ? await inner(context) : undefined;
        if (result === false) return false;
        const amount = result === undefined ? context.depositAmount : result;
        let value: bigint;
        try {
          value = BigInt(amount);
        } catch {
          throw new X402PaymentRequiredError(
            `Deposit amount "${String(amount)}" is not an integer; cannot check it against maxAmount.`,
          );
        }
        if (value > maxAmount) {
          throw new X402PaymentRequiredError(
            `batch-settlement deposit of ${value} exceeds maxAmount ${maxAmount}. ` +
              'Funding a channel authorizes the whole deposit up front, not just this call — ' +
              'raise maxAmount or lower depositPolicy.depositMultiplier / depositStrategy.',
          );
        }
        return result;
      },
    };
  }

  /**
   * Retrieve the current state of a task.
   * Dispatches through the protocol binding selected from the AgentCard.
   *
   * Spec a2a-v0.3 §TaskQueryParams: pass `historyLength` to bound the
   * size of the `history` slice the server returns. Useful for polling
   * long-running conversations without pulling the whole transcript.
   */
  async getTask(
    taskId: string,
    options?: { historyLength?: number; metadata?: Record<string, unknown> },
  ): Promise<Task> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const params: Record<string, unknown> = { id: taskId };
    if (options?.historyLength !== undefined) {
      params.historyLength = options.historyLength;
    }
    if (this._resolved!.version === '0.3' && options?.metadata !== undefined) {
      params.metadata = options.metadata;
    }
    const result = await this._callTransport(A2A_METHODS.GET_TASK, params);
    return this._parser!.parseTask(result);
  }

  /**
   * Request cancellation of a task.
   * Dispatches through the protocol binding selected from the AgentCard.
   */
  async cancelTask(taskId: string): Promise<Task> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const result = await this._callTransport(A2A_METHODS.CANCEL_TASK, {
      id: taskId,
    });
    return this._parser!.parseTask(result);
  }

  /** List tasks exposed by an A2A v1.0 agent. */
  async listTasks(options: ListTasksParams = {}): Promise<ListTasksResult> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    if (this._resolved!.version !== '1.0') {
      throw new VersionNotSupportedError('ListTasks requires A2A v1.0');
    }
    await this._ensureAuthenticated();
    const raw = (await this._callTransport(
      A2A_METHODS.LIST_TASKS,
      options,
    )) as Omit<ListTasksResult, 'tasks'> & { tasks?: unknown[] };
    return {
      tasks: (raw.tasks ?? []).map((task) => this._parser!.parseTask(task)),
      nextPageToken: raw.nextPageToken ?? '',
      pageSize: raw.pageSize ?? 0,
      totalSize: raw.totalSize ?? 0,
    };
  }

  /** Subscribe to updates for an existing task. */
  async *subscribeTask(
    taskId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<TaskStatusUpdateEvent | TaskArtifactUpdateEvent> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const headers = this._buildHeaders({ Accept: 'text/event-stream' });
    const url = new URL(this._endpointUrl!);
    this._applyAuth(
      { headers, url },
      [
        'Content-Type',
        'Accept',
        ...(this._resolved?.version === '1.0' ? ['A2A-Version'] : []),
        ...(this._extensions.size > 0
          ? [this._extensionHeaderName()]
          : []),
      ],
    );
    const streamController = new AbortController();
    const transportSignal = signal
      ? AbortSignal.any([signal, streamController.signal])
      : streamController.signal;
    try {
      const response = await this._transport!.stream({
        method: A2A_METHODS.RESUBSCRIBE,
        params: this._withServiceParams({ id: taskId }),
        endpointUrl: url.toString(),
        headers,
        signal: transportSignal,
      });
      // JSON-RPC servers may return a unary error instead of opening SSE.
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) {
        const jsonRpcResponse = (await response.json()) as JSONRPCResponse;
        if ('error' in jsonRpcResponse && jsonRpcResponse.error) {
          const { code, message, data } = jsonRpcResponse.error;
          const ErrorClass = ERROR_CODE_MAP[code] ?? InternalError;
          throw new ErrorClass(message, data);
        }
        return;
      }
      yield* parseSSEStream(response, this._parser!);
    } finally {
      streamController.abort();
    }
  }

  /** Create or replace a task push-notification configuration. */
  async createTaskPushNotificationConfig(
    config: TaskPushNotificationConfig,
  ): Promise<TaskPushNotificationConfig> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const result = await this._callTransport(
      A2A_METHODS.SET_PUSH_CONFIG,
      this._formatPushConfig(config),
    );
    return this._parsePushConfig(result);
  }

  async getTaskPushNotificationConfig(
    taskId: string,
    configId?: string,
  ): Promise<TaskPushNotificationConfig> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    if (this._resolved!.version === '1.0' && !configId) {
      throw new InvalidParamsError(
        'A push-notification config ID is required by A2A v1.0',
      );
    }
    const params = this._resolved!.version === '0.3'
      ? { id: taskId, ...(configId ? { pushNotificationConfigId: configId } : {}) }
      : { taskId, id: configId };
    const result = await this._callTransport(A2A_METHODS.GET_PUSH_CONFIG, params);
    return this._parsePushConfig(result);
  }

  async listTaskPushNotificationConfigs(
    taskId: string,
  ): Promise<TaskPushNotificationConfig[]> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const params = this._resolved!.version === '0.3' ? { id: taskId } : { taskId };
    const result = await this._callTransport(A2A_METHODS.LIST_PUSH_CONFIGS, params);
    const list = Array.isArray(result)
      ? result
      : ((result as { configs?: unknown[] }).configs ?? []);
    return list.map((config) => this._parsePushConfig(config));
  }

  async deleteTaskPushNotificationConfig(
    taskId: string,
    configId: string,
  ): Promise<void> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    const params = this._resolved!.version === '0.3'
      ? { id: taskId, pushNotificationConfigId: configId }
      : { taskId, id: configId };
    await this._callTransport(A2A_METHODS.DELETE_PUSH_CONFIG, params);
  }

  /** Retrieve the authenticated extended AgentCard. */
  async getExtendedAgentCard(): Promise<AgentCardV03 | AgentCardV10> {
    this._assertNotAuthProviderReentry();
    await this._ensureResolved();
    await this._ensureAuthenticated();
    return (await this._callTransport(
      A2A_METHODS.GET_EXTENDED_CARD,
      {},
    )) as AgentCardV03 | AgentCardV10;
  }

  /**
   * Get the resolved AgentCard. Fetches from the server if not already cached.
   */
  async getAgentCard(): Promise<AgentCardV03 | AgentCardV10> {
    await this._ensureResolved();
    return this._resolved!.card;
  }

  // ─── Private Methods ───

  /**
   * Resolve security requirements from the agent card and call AuthProvider.
   *
   * SDK handles: requirement normalization, scheme class construction,
   * OR-of-ANDs structure, OAuth2 flow expansion.
   * Client handles: credential acquisition via provide() callback.
   */
  private async _ensureAuthenticated(): Promise<void> {
    this._assertNotAuthProviderReentry();
    if (this._resolvedSchemes) return;
    if (!this._authProvider) return;

    if (!this._authInitializationPromise) {
      this._authInitializationPromise = this._initializeAuthentication();
    }
    const pending = this._authInitializationPromise;
    try {
      await pending;
    } finally {
      if (this._authInitializationPromise === pending) {
        this._authInitializationPromise = undefined;
      }
    }
  }

  private async _initializeAuthentication(): Promise<void> {
    if (this._resolvedSchemes) return;
    const authProvider = this._authProvider;
    if (!authProvider) return;

    const card = this._resolved!.card;
    const rawCard = card as unknown as Record<string, unknown>;

    // v0.3 uses "security", v1.0 uses "securityRequirements"
    const rawRequirementsValue =
      rawCard.security ?? rawCard.securityRequirements ?? [];
    if (!Array.isArray(rawRequirementsValue)) {
      throw new InvalidAgentResponseError(
        'AgentCard security requirements must be an array.',
      );
    }
    const rawRequirementsField = rawRequirementsValue;
    if (rawRequirementsField.length === 0) {
      this._resolvedSchemes = [];
      return;
    }

    // Normalize v1.0 wrapped format { schemes: { name: { list: [...] } } }
    // to internal flat format { name: [...] }
    const rawRequirements = rawRequirementsField.map((req) => {
      if (!req || typeof req !== 'object' || Array.isArray(req)) {
        throw new InvalidAgentResponseError(
          'Each AgentCard security requirement must be an object.',
        );
      }
      const r = req as Record<string, unknown>;
      if (this._resolved!.version === '1.0') {
        // v1.0 format
        const requirementKeys = Object.keys(r);
        if (
          requirementKeys.length !== 1 ||
          requirementKeys[0] !== 'schemes'
        ) {
          throw new InvalidAgentResponseError(
            'A v1.0 AgentCard security requirement may contain only schemes.',
          );
        }
        if (
          !r.schemes ||
          typeof r.schemes !== 'object' ||
          Array.isArray(r.schemes)
        ) {
          throw new InvalidAgentResponseError(
            'AgentCard security requirement schemes must be an object.',
          );
        }
        const flatEntries: Array<[string, string[]]> = [];
        for (const [name, val] of Object.entries(r.schemes as Record<string, unknown>)) {
          if (!val || typeof val !== 'object' || Array.isArray(val)) {
            throw new InvalidAgentResponseError(
              `AgentCard security requirement "${name}" must be a StringList object.`,
            );
          }
          const v = val as { list?: unknown; values?: unknown };
          const keys = Object.keys(v);
          const unknownKey = keys.find(
            (key) => key !== 'list' && key !== 'values',
          );
          if (unknownKey !== undefined) {
            throw new InvalidAgentResponseError(
              `AgentCard security requirement "${name}" contains unknown StringList field "${unknownKey}".`,
            );
          }
          if (Object.hasOwn(v, 'list') && Object.hasOwn(v, 'values')) {
            throw new InvalidAgentResponseError(
              `AgentCard security requirement "${name}" cannot contain both list and values.`,
            );
          }
          // `list` is the A2A v1.0 StringList field. Accept `values` as a
          // compatibility bridge for cards emitted by older a2x releases.
          const scopes = Object.hasOwn(v, 'list')
            ? v.list
            : Object.hasOwn(v, 'values')
              ? v.values
              : [];
          if (
            !Array.isArray(scopes) ||
            !scopes.every((scope): scope is string => typeof scope === 'string')
          ) {
            throw new InvalidAgentResponseError(
              `AgentCard security requirement "${name}" must contain an array of strings.`,
            );
          }
          flatEntries.push([name, scopes]);
        }
        return Object.fromEntries(flatEntries);
      }
      // v0.3 format is already flat, but still comes from an untrusted card.
      const flatEntries: Array<[string, string[]]> = [];
      for (const [name, scopes] of Object.entries(r)) {
        if (
          !Array.isArray(scopes) ||
          !scopes.every((scope): scope is string => typeof scope === 'string')
        ) {
          throw new InvalidAgentResponseError(
            `AgentCard security requirement "${name}" must contain an array of strings.`,
          );
        }
        flatEntries.push([name, scopes]);
      }
      return Object.fromEntries(flatEntries);
    });

    const rawSchemesValue = rawCard.securitySchemes;
    if (
      rawSchemesValue !== undefined &&
      (!rawSchemesValue ||
        typeof rawSchemesValue !== 'object' ||
        Array.isArray(rawSchemesValue))
    ) {
      throw new InvalidAgentResponseError(
        'AgentCard securitySchemes must be an object.',
      );
    }
    const rawSchemes = rawSchemesValue ?? {};

    const requirements = normalizeRequirements(
      rawRequirements,
      rawSchemes as Parameters<typeof normalizeRequirements>[1],
    );
    if (requirements.length === 0) {
      throw new UnsupportedOperationError(
        'The AgentCard requires authentication, but none of its security requirement alternatives can be satisfied safely.',
      );
    }
    if (requirements.some((group) => group.length === 0)) {
      // An explicit empty requirement is an anonymous OR alternative.
      this._resolvedSchemes = [];
      return;
    }

    const invocation: AuthProviderInvocation = {
      client: this,
      callback: 'provide',
      active: true,
    };
    try {
      this._resolvedSchemes = await authProviderInvocation.run(
        invocation,
        () => authProvider.provide(requirements),
      );
    } finally {
      // Async resources retained by the provider may outlive the callback.
      // They are no longer re-entry once the callback itself has settled.
      invocation.active = false;
      authProviderInvocation.close(invocation);
    }
    this._authGeneration += 1;
  }

  private _assertNotAuthProviderReentry(): void {
    const invocation = authProviderInvocation.getStore(this);
    if (!invocation) return;
    const purpose = invocation.callback === 'provide' ? 'acquisition' : 'refresh';
    throw new UnsupportedOperationError(
      `AuthProvider.${invocation.callback}() cannot call an authenticated operation ` +
        `on the same A2XClient; use a separate client or transport for credential ${purpose}.`,
    );
  }

  /**
   * Apply resolved auth schemes to the request context.
   */
  private _applyAuth(
    ctx: AuthRequestContext,
    transportOwnedHeaders: readonly string[],
  ): void {
    if (!this._resolvedSchemes) return;
    replaceHeaderBag(ctx.headers, normalizeHeaderBag(ctx.headers));
    const protectedValues = new Map(
      transportOwnedHeaders.map((name) => [
        name.toLowerCase(),
        getHeaderValue(ctx.headers, name),
      ]),
    );
    for (const scheme of this._resolvedSchemes) {
      // Give each scheme the current case-normalized headers, then normalize
      // its reads/writes/deletes before applying the next scheme.
      const nextHeaders = { ...ctx.headers };
      scheme.applyToRequest({ headers: nextHeaders, url: ctx.url });
      const normalized = normalizeHeaderBag(nextHeaders);
      for (const [name, value] of protectedValues) {
        if (getHeaderValue(normalized, name) !== value) {
          throw new UnsupportedOperationError(
            `Authentication cannot overwrite transport-owned header "${name}".`,
          );
        }
      }
      replaceHeaderBag(ctx.headers, normalized);
    }
  }

  private async _ensureResolved(): Promise<void> {
    if (this._resolved) return;
    if (!this._resolutionPromise) {
      this._resolutionPromise = this._resolveOnce();
    }
    const pending = this._resolutionPromise;
    try {
      await pending;
    } finally {
      if (this._resolutionPromise === pending) {
        this._resolutionPromise = undefined;
      }
    }
  }

  private async _resolveOnce(): Promise<void> {
    if (this._resolved) return;
    let resolved: ResolvedAgentCard;
    if (typeof this._urlOrCard === 'string') {
      resolved = await resolveAgentCard(this._urlOrCard, {
        fetch: this._fetchImpl,
        headers: this._headers,
      });
    } else {
      // AgentCard object provided directly
      const card = this._urlOrCard;
      const version = detectProtocolVersion(
        card as unknown as Record<string, unknown>,
      );
      const selected = selectAgentInterface(
        card,
        version,
        this._preferredTransports,
      );
      resolved = {
        card,
        version,
        baseUrl: new URL(selected.url).origin,
      };
    }

    // Validate every derived value before publishing any resolved state. A
    // failed discovery must remain retryable on the next request.
    const parser = getResponseParser(resolved.version);
    const selected = selectAgentInterface(
      resolved.card,
      resolved.version,
      this._preferredTransports,
    );
    const transport: A2XClientTransport =
      selected.binding === A2A_TRANSPORTS.HTTP_JSON
        ? new HttpJsonClientTransport(this._fetchImpl)
        : new JsonRpcClientTransport(this._fetchImpl, resolved.version);
    this._resolved = resolved;
    this._parser = parser;
    this._endpointUrl = selected.url;
    this._tenant = selected.tenant;
    this._transport = transport;
    this._activateX402Extension();
  }

  /**
   * Pick the x402 URI to activate from the resolved AgentCard. The
   * constructor seeds the legacy v0.2 URI as a backward-compatible baseline;
   * if the card advertises the foundation URI, upgrade to it. Signing
   * dispatches on the version of the envelope actually received, so the
   * activated URI never constrains what this client can decode.
   */
  private _activateX402Extension(): void {
    if (!this._x402) return;
    // A caller-registered v0.2 URI is an explicit "this client decodes V1
    // only" declaration, so leave the activation set untouched. A V1 server
    // serves it; a V2 server fails it fast with `invalid_x402_version`
    // instead of emitting envelopes the caller said it cannot parse.
    // Sending the v0.2 URI alone (not alongside the foundation URI) is what
    // keeps the declaration legible to any peer. The x402 activation family
    // means it still satisfies an agent that requires the foundation URI.
    if (!this._x402UriAutoSeeded) return;
    const card = this._resolved?.card as
      | { capabilities?: { extensions?: Array<{ uri?: string }> } }
      | undefined;
    const advertised = new Set(
      (card?.capabilities?.extensions ?? [])
        .map((e) => e.uri)
        .filter((u): u is string => typeof u === 'string'),
    );
    if (advertised.has(X402_FOUNDATION_EXTENSION_URI)) {
      this._extensions.add(X402_FOUNDATION_EXTENSION_URI);
      this._extensions.delete(X402_EXTENSION_URI);
    }
  }

  /**
   * Format SendMessageParams for the target protocol version.
   * v0.3 servers expect `kind` discriminators and different field structures.
   */
  private _formatParams(params: SendMessageParams): unknown {
    if (this._resolved?.version === '1.0') {
      const formatted = JSON.parse(JSON.stringify(params)) as Record<string, unknown>;
      const message = formatted.message as Record<string, unknown>;
      if (typeof message.role === 'string') {
        message.role = ROLE_TO_V10.get(message.role as 'user' | 'agent') ?? message.role;
      }
      const configuration = formatted.configuration as
        | Record<string, unknown>
        | undefined;
      if (configuration) {
        if (typeof configuration.blocking === 'boolean') {
          configuration.returnImmediately = !configuration.blocking;
          delete configuration.blocking;
        }
        const push = configuration.pushNotificationConfig as
          | Record<string, unknown>
          | undefined;
        if (push) {
          configuration.taskPushNotificationConfig = {
            taskId: '',
            ...push,
            ...(push.authentication && typeof push.authentication === 'object'
              ? {
                  authentication: {
                    scheme: (push.authentication as { schemes?: string[] }).schemes?.[0],
                    ...((push.authentication as { credentials?: string }).credentials
                      ? {
                          credentials: (push.authentication as { credentials?: string })
                            .credentials,
                        }
                      : {}),
                  },
                }
              : {}),
          };
          delete configuration.pushNotificationConfig;
        }
      }
      return formatted;
    }

    // Deep clone to avoid mutating the original
    const formatted = JSON.parse(JSON.stringify(params)) as Record<string, unknown>;

    // Format message
    const message = formatted.message as Record<string, unknown> | undefined;
    if (message) {
      if (!message.kind) message.kind = 'message';
      const parts = message.parts as Array<Record<string, unknown>> | undefined;
      if (parts) {
        message.parts = parts.map(formatPartToV03);
      }
    }

    // configuration is now spec-shaped on the public API surface
    // (`blocking`, `pushNotificationConfig`, …) — passthrough.
    return formatted;
  }

  private _formatPushConfig(config: TaskPushNotificationConfig): unknown {
    if (this._resolved?.version === '0.3') return config;
    const inner = config.pushNotificationConfig;
    return {
      taskId: config.taskId,
      id: inner.id,
      url: inner.url,
      ...(inner.token !== undefined ? { token: inner.token } : {}),
      ...(inner.authentication !== undefined
        ? {
            authentication: {
              scheme: inner.authentication.schemes[0],
              ...(inner.authentication.credentials !== undefined
                ? { credentials: inner.authentication.credentials }
                : {}),
            },
          }
        : {}),
    };
  }

  private _parsePushConfig(raw: unknown): TaskPushNotificationConfig {
    const value = raw as Record<string, unknown>;
    if (value.pushNotificationConfig) {
      return value as unknown as TaskPushNotificationConfig;
    }
    const authentication = value.authentication as
      | { scheme?: string; credentials?: string }
      | undefined;
    return {
      taskId: String(value.taskId ?? ''),
      pushNotificationConfig: {
        id: String(value.id ?? ''),
        url: String(value.url ?? ''),
        ...(value.token !== undefined ? { token: String(value.token) } : {}),
        ...(authentication?.scheme
          ? {
              authentication: {
                schemes: [authentication.scheme],
                ...(authentication.credentials !== undefined
                  ? { credentials: authentication.credentials }
                  : {}),
              },
            }
          : {}),
      },
    };
  }

  private _buildHeaders(
    extra?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type':
        this._transport?.binding === A2A_TRANSPORTS.HTTP_JSON
          ? 'application/a2a+json'
          : 'application/json',
      ...extra,
      ...this._headers,
    };
    if (this._resolved?.version === '1.0') {
      headers['A2A-Version'] = '1.0';
    }
    if (this._extensions.size > 0) {
      // Multiple active extensions are comma-separated per standard HTTP
      // list-header convention. A2A v1.0 renamed the activation header.
      headers[
        this._resolved?.version === '1.0'
          ? 'A2A-Extensions'
          : 'X-A2A-Extensions'
      ] = [...this._extensions].join(', ');
    }
    return headers;
  }

  private async _callTransport(
    method: string,
    params: unknown,
    onTransport?: () => void | Promise<void>,
    onAuthApplied?: (generation: number) => void,
  ): Promise<unknown> {
    const headers = this._buildHeaders();
    const url = new URL(this._endpointUrl!);

    this._applyAuth(
      { headers, url },
      [
        'Content-Type',
        ...(this._resolved?.version === '1.0' ? ['A2A-Version'] : []),
        ...(this._extensions.size > 0
          ? [this._extensionHeaderName()]
          : []),
      ],
    );
    onAuthApplied?.(this._authGeneration);
    return this._transport!.call({
      method,
      params: this._withServiceParams(params),
      endpointUrl: url.toString(),
      headers,
      onTransport,
    });
  }

  private _extensionHeaderName(): string {
    return this._resolved?.version === '1.0'
      ? 'A2A-Extensions'
      : 'X-A2A-Extensions';
  }

  private _withServiceParams(params: unknown): unknown {
    if (!this._tenant || this._resolved?.version !== '1.0') return params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { tenant: this._tenant };
    }
    return { ...(params as Record<string, unknown>), tenant: this._tenant };
  }

  /**
   * Per A2A spec, an auth failure on a task-creating call surfaces as a
   * Task in `auth-required` state — not as a transport error and not as a
   * binding-level error. When the AuthProvider supports `refresh()`, the
   * client refreshes credentials once and retries the same call.
   */
  private async _refreshAuth(expectedGeneration: number): Promise<boolean> {
    if (!this._authProvider?.refresh || !this._resolvedSchemes) return false;
    if (this._authGeneration !== expectedGeneration) {
      // A later generation may itself already be refreshing. Waiting for that
      // work prevents a stale failure from spending its sole retry on the
      // intermediate credentials that triggered the newer refresh.
      return this._authRefreshPromise
        ? await this._authRefreshPromise
        : true;
    }
    if (!this._authRefreshPromise) {
      const authProvider = this._authProvider;
      const schemes = snapshotAuthSchemes(this._resolvedSchemes);
      this._authRefreshPromise = (async () => {
        const invocation: AuthProviderInvocation = {
          client: this,
          callback: 'refresh',
          active: true,
        };
        let refreshed: AuthScheme[];
        try {
          refreshed = await authProviderInvocation.run(
            invocation,
            () => authProvider.refresh!(schemes),
          );
        } finally {
          invocation.active = false;
          authProviderInvocation.close(invocation);
        }
        // The provider retains the objects it received and returned. Publish a
        // second snapshot so later provider-side mutation cannot alter the
        // generation that requests observe.
        this._resolvedSchemes = snapshotAuthSchemes(refreshed);
        this._authGeneration += 1;
        return true;
      })();
    }
    const pending = this._authRefreshPromise;
    try {
      return await pending;
    } finally {
      if (this._authRefreshPromise === pending) {
        this._authRefreshPromise = undefined;
      }
    }
  }
}

/** Lowest multiplier `@x402/evm`'s `validateDepositPolicy` accepts. */
const MIN_DEPOSIT_MULTIPLIER = 3;

/**
 * True when a `batch-settlement` requirement can be constructed with the
 * configured deposit policy. Every other scheme passes through.
 *
 * The peer validates this during scheme construction regardless of whether
 * the current channel needs a deposit. Filtering the unusable option here
 * preserves the clean `X402NoSupportedRequirementError` instead of leaking a
 * generic constructor error. Deposit affordability is deliberately not
 * predicted here: only the scheme can know, after reading storage, whether it
 * will fund the channel or emit a voucher-only payload.
 */
function hasUsableBatchDepositPolicy(
  requirement: X402PaymentRequirements,
  x402: A2XClientX402Options,
): boolean {
  if (requirement.scheme !== 'batch-settlement') return true;
  const batchSettlement = x402.batchSettlement;
  if (!batchSettlement) return true;

  const configured = batchSettlement.depositPolicy?.depositMultiplier;
  return (
    configured === undefined ||
    (Number.isInteger(configured) && configured >= MIN_DEPOSIT_MULTIPLIER)
  );
}

function isWithinBudget(
  requirement: X402PaymentRequirements,
  version: X402Version,
  maxAmount: bigint,
): boolean {
  try {
    const amount =
      version === 1
        ? (requirement as unknown as Record<string, unknown>).maxAmountRequired
        : (requirement as unknown as Record<string, unknown>).amount;
    return typeof amount === 'string' && BigInt(amount) <= maxAmount;
  } catch {
    // A cap cannot be authoritative when the amount is unparseable.
    return false;
  }
}

/**
 * Require each offer's amount field to agree with its envelope version.
 * JSON objects may carry unknown extension keys, but accepting the other
 * version's amount key makes it ambiguous which value policy inspected and
 * which value the version-specific signer will authorize.
 */
function hasConsistentAmountShape(
  requirement: X402PaymentRequirements,
  version: X402Version,
): boolean {
  const record = requirement as unknown as Record<string, unknown>;
  const hasV1Amount = Object.prototype.hasOwnProperty.call(
    record,
    'maxAmountRequired',
  );
  const hasV2Amount = Object.prototype.hasOwnProperty.call(record, 'amount');

  return version === 1
    ? hasV1Amount &&
        typeof record.maxAmountRequired === 'string' &&
        !hasV2Amount
    : hasV2Amount && typeof record.amount === 'string' && !hasV1Amount;
}
