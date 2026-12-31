import type { ProviderAuthInfo } from './server-info-types.js';

import { isHttpUrl, isPlainObject } from '@enbox/common';

/** Registration methods recognized by Enbox DWN clients. */
export type DwnRegistrationMethod = 'provider-auth' | 'proof-of-work' | 'blind-token';

/**
 * Parsed registration capabilities advertised by a DWN server's `GET /info` response.
 *
 * Preserves overlapping requirements without collapsing them into a single enum so
 * callers can handle combinations (such as `proof-of-work` + `terms-of-service` or
 * `provider-auth` + `blind-token`) and surface unknown requirements cleanly.
 */
export interface DwnRegistrationCapabilities {
  /** Supported registration methods advertised by the server, in advertised order. */
  readonly methods: readonly DwnRegistrationMethod[];
  /** Whether the server advertises `'terms-of-service'`. */
  readonly requiresTermsOfService: boolean;
  /**
   * `true` only when `registrationRequirements` is empty (`[]`).
   * Does not imply open tenancy, since a pre-registered-only server also returns `[]`.
   */
  readonly hasNoAdvertisedRequirements: boolean;
  /** Validated `provider-auth-v0` endpoint metadata, when advertised and complete. */
  readonly providerAuth?: ProviderAuthInfo;
  /** Extension metadata advertised under `serverInfo.blindToken`, when present as a plain object. */
  readonly blindToken?: Record<string, unknown>;
  /** Unrecognized requirement strings advertised in `registrationRequirements`. */
  readonly unknownRequirements: readonly string[];
  /**
   * `true` when the server advertises no requirements (`hasNoAdvertisedRequirements`)
   * or at least one usable supported registration method (`methods.length > 0`).
   */
  readonly isSupported: boolean;
  /** Human-readable explanation when `isSupported` is `false`. */
  readonly unsupportedReason?: string;
}

/** Options for {@link selectPreferredRegistrationMethod}. */
export interface SelectRegistrationMethodOptions {
  /**
   * Prefer `'blind-token'` over non-credit methods when multiple methods are advertised.
   * Defaults to `false` so callers do not silently spend credits when a non-credit method
   * (`'provider-auth'` or `'proof-of-work'`) is available.
   */
  readonly preferBlindToken?: boolean;
}

const REQUIREMENT_PROVIDER_AUTH = 'provider-auth-v0';
const REQUIREMENT_PROOF_OF_WORK = 'proof-of-work-sha256-v0';
const REQUIREMENT_BLIND_TOKEN = 'blind-token-v1';
const REQUIREMENT_TERMS_OF_SERVICE = 'terms-of-service';

type ClassifiedRequirements = {
  methods: DwnRegistrationMethod[];
  unknownRequirements: string[];
  requiresTermsOfService: boolean;
  providerAuth?: ProviderAuthInfo;
  blindToken?: Record<string, unknown>;
  hasIncompleteProviderAuth: boolean;
};

function isValidHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && isHttpUrl(value);
}

function addUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function validateServerInfoRequirements(
  serverInfo: unknown,
): { info: Record<string, unknown>; requirements: string[] } {
  if (!isPlainObject(serverInfo)) {
    throw new TypeError('Invalid server info: expected a plain object.');
  }

  const rawRequirements = serverInfo.registrationRequirements;
  if (!Array.isArray(rawRequirements)) {
    throw new TypeError('Invalid server info: registrationRequirements must be an array of non-empty strings.');
  }

  const requirements: string[] = [];
  for (const entry of rawRequirements) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new TypeError('Invalid server info: registrationRequirements must be an array of non-empty strings.');
    }
    requirements.push(entry);
  }

  return { info: serverInfo, requirements };
}

function parseProviderAuth(value: unknown): ProviderAuthInfo | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const { authorizeUrl, tokenUrl, refreshUrl, managementUrl } = value;
  if (!isValidHttpUrl(authorizeUrl) || !isValidHttpUrl(tokenUrl)) {
    return undefined;
  }

  return {
    authorizeUrl,
    tokenUrl,
    ...(isValidHttpUrl(refreshUrl) ? { refreshUrl } : {}),
    ...(isValidHttpUrl(managementUrl) ? { managementUrl } : {}),
  };
}

function parseBlindToken(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? { ...value } : undefined;
}

function classifyRequirements(
  info: Record<string, unknown>,
  requirements: readonly string[],
): ClassifiedRequirements {
  const methods: DwnRegistrationMethod[] = [];
  const unknownRequirements: string[] = [];
  let requiresTermsOfService = false;
  let providerAuth: ProviderAuthInfo | undefined;
  let blindToken: Record<string, unknown> | undefined;
  let hasIncompleteProviderAuth = false;

  for (const requirement of requirements) {
    switch (requirement) {
      case REQUIREMENT_PROVIDER_AUTH: {
        const parsedProviderAuth = parseProviderAuth(info.providerAuth);
        if (parsedProviderAuth !== undefined) {
          providerAuth = parsedProviderAuth;
          addUnique(methods, 'provider-auth');
        } else {
          hasIncompleteProviderAuth = true;
        }
        break;
      }
      case REQUIREMENT_PROOF_OF_WORK:
        addUnique(methods, 'proof-of-work');
        break;
      case REQUIREMENT_BLIND_TOKEN:
        addUnique(methods, 'blind-token');
        blindToken = parseBlindToken(info.blindToken) ?? blindToken;
        break;
      case REQUIREMENT_TERMS_OF_SERVICE:
        requiresTermsOfService = true;
        break;
      default:
        addUnique(unknownRequirements, requirement);
        break;
    }
  }

  return {
    methods,
    unknownRequirements,
    requiresTermsOfService,
    providerAuth,
    blindToken,
    hasIncompleteProviderAuth,
  };
}

function buildUnsupportedReason(
  hasIncompleteProviderAuth: boolean,
  unknownRequirements: readonly string[],
): string {
  if (hasIncompleteProviderAuth) {
    return 'Server advertises provider-auth-v0 without valid providerAuth.authorizeUrl and providerAuth.tokenUrl metadata.';
  }
  if (unknownRequirements.length > 0) {
    return `Server advertises unsupported registration requirements: ${unknownRequirements.join(', ')}.`;
  }
  return 'Server requires terms-of-service without advertising a supported registration method.';
}

/**
 * Validates a DWN `GET /info` payload and parses its registration capabilities.
 *
 * Throws a {@link TypeError} if `serverInfo` is not a plain object or if
 * `registrationRequirements` is missing, not an array, or contains non-string
 * or blank entries.
 */
export function parseDwnRegistrationCapabilities(serverInfo: unknown): DwnRegistrationCapabilities {
  const { info, requirements } = validateServerInfoRequirements(serverInfo);

  if (requirements.length === 0) {
    return {
      methods                     : [],
      requiresTermsOfService      : false,
      hasNoAdvertisedRequirements : true,
      unknownRequirements         : [],
      isSupported                 : true,
    };
  }

  const {
    methods,
    unknownRequirements,
    requiresTermsOfService,
    providerAuth,
    blindToken,
    hasIncompleteProviderAuth,
  } = classifyRequirements(info, requirements);

  const isSupported = methods.length > 0;
  const unsupportedReason = isSupported
    ? undefined
    : buildUnsupportedReason(hasIncompleteProviderAuth, unknownRequirements);

  return {
    methods,
    requiresTermsOfService,
    hasNoAdvertisedRequirements: false,
    ...(providerAuth === undefined ? {} : { providerAuth }),
    ...(blindToken === undefined ? {} : { blindToken }),
    unknownRequirements,
    isSupported,
    ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
  };
}

/**
 * Selects the preferred registration method from parsed DWN capabilities.
 *
 * Non-credit methods (`'provider-auth'`, `'proof-of-work'`) are preferred over
 * `'blind-token'` by default so callers do not silently spend storage credits
 * unless `options.preferBlindToken` is `true`.
 *
 * Returns `undefined` when no supported registration method is advertised.
 */
export function selectPreferredRegistrationMethod(
  capabilities: DwnRegistrationCapabilities,
  options?: SelectRegistrationMethodOptions,
): DwnRegistrationMethod | undefined {
  if (!capabilities.isSupported || capabilities.methods.length === 0) {
    return undefined;
  }

  const preferenceOrder: readonly DwnRegistrationMethod[] = options?.preferBlindToken === true
    ? ['blind-token', 'provider-auth', 'proof-of-work']
    : ['provider-auth', 'proof-of-work', 'blind-token'];

  return preferenceOrder.find((method): boolean => capabilities.methods.includes(method));
}
