import '../protocol'
import { createJwtAnatomyCard } from './graphics'
import { createIcon } from './icons'
import { copyText, showToast } from './styles'
import type {
  AuthConfig,
  EffectiveAuthConfig,
  HttpDocument,
  JwtAlgorithm
} from './types'
import { createCheckboxHitbox, createPasswordInput, nextUid } from './ui-components'

export interface DecodedJwtInfo {
  header: Record<string, unknown>
  payload: Record<string, unknown>
  expired: boolean
  expiresAt?: number
  secondsRemaining?: number
}

export interface OAuthCachedStatus {
  expiresAt?: number
  expiresIn?: number
  fetchedAt?: number
  scope?: string
}

export interface PkcePendingState {
  authorizeUrl: string
  callbackUrl: string
  abort: AbortController
  starting?: boolean
}

export interface DevicePendingState {
  sessionId: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresAt: number
  intervalSec: number
  polling: boolean
  pollTimer?: ReturnType<typeof globalThis.setTimeout>
  statusMessage?: string
  starting?: boolean
  abort?: AbortController
}

export interface AuthPanelOptions {
  scopeId: string
  auth: AuthConfig
  defaultAuth?: EffectiveAuthConfig
  locked?: boolean
  allowInherit?: boolean
  allowOAuth2?: boolean
  fileVariables?: () => Record<string, string>
  activeEnv?: () => string | undefined
  oauthStatusByScope?: Map<string, OAuthCachedStatus>
  pkcePendingByScope?: Map<string, PkcePendingState>
  devicePendingByScope?: Map<string, DevicePendingState>
  onChange: (nextAuth: AuthConfig, opts?: { rerender?: boolean; coalesceMs?: number }) => void
  onRequestRerender?: () => void
  onEditFileDefault?: () => void
  tipText?: string
}

export interface FileDefaultAuthBarOptions {
  locked?: boolean
  expanded?: boolean
  onToggle?: (open: boolean) => void
}

interface JwtSignerDraft {
  algorithm: JwtAlgorithm
  secret: string
  expiresInSec: string
  payload: string
  open: boolean
  busy: boolean
}

const defaultOAuthStatusByScope = new Map<string, OAuthCachedStatus>()
const defaultPkcePendingByScope = new Map<string, PkcePendingState>()
const defaultDevicePendingByScope = new Map<string, DevicePendingState>()
const tokenFetchAbortByScope = new Map<string, AbortController>()
const jwtDraftByScope = new Map<string, JwtSignerDraft>()
const MAX_JWT_DRAFTS = 50
let defaultRailAuthExpanded = false

const JWT_ALGORITHMS: JwtAlgorithm[] = ['HS256', 'HS384', 'HS512', 'RS256', 'ES256']

function looksLikeRawSecret(val: string): boolean {
  const t = val.trim()
  if (!t) return false
  if (/^\{\{[^}]+\}\}$/.test(t)) return false
  if (t.includes('{{')) return false
  return t.length >= 6
}

function decodeBase64UrlUtf8(seg: string): string | null {
  if (!seg || !/^[A-Za-z0-9_-]+$/.test(seg)) return null
  const padded = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4)
  try {
    const bin = atob(padded)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return null
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Pure browser-side JWT header & payload decoder (base64url UTF-8).
 * Never verifies signatures in the browser; returns null for non-JWT or template tokens.
 */
export function decodeJwtPayloadSafe(token: string): DecodedJwtInfo | null {
  if (typeof token !== 'string') return null
  const raw = token.trim().replace(/^Bearer\s+/i, '').trim()
  if (!raw || raw.includes('{{')) return null
  const parts = raw.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null

  const headerText = decodeBase64UrlUtf8(parts[0])
  const payloadText = decodeBase64UrlUtf8(parts[1])
  if (!headerText || !payloadText) return null

  try {
    const header: unknown = JSON.parse(headerText)
    const payload: unknown = JSON.parse(payloadText)
    if (!isPlainRecord(header) || !isPlainRecord(payload)) return null

    const expSec =
      typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined
    const expiresAt = expSec !== undefined ? expSec * 1000 : undefined
    const secondsRemaining =
      expiresAt !== undefined ? Math.floor((expiresAt - Date.now()) / 1000) : undefined
    const expired = secondsRemaining !== undefined ? secondsRemaining <= 0 : false

    return {
      header,
      payload,
      expired,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(secondsRemaining !== undefined ? { secondsRemaining } : {})
    }
  } catch {
    return null
  }
}

export function authSchemeLabel(
  auth: AuthConfig | undefined,
  defaultAuth?: EffectiveAuthConfig
): string {
  if (!auth || auth.type === 'none') return 'No Auth'
  if (auth.type === 'inherit') {
    const eff = defaultAuth && defaultAuth.type !== 'none' ? authSchemeLabel(defaultAuth) : 'None'
    return `Inherit (${eff})`
  }
  switch (auth.type) {
    case 'bearer':
      return 'Bearer'
    case 'basic':
      return 'Basic'
    case 'apikey':
      return 'API Key'
    case 'oauth2':
      return auth.grantType === 'device_code'
        ? 'OAuth 2.0 (Device)'
        : auth.grantType === 'authorization_code'
          ? 'OAuth 2.0 (PKCE)'
          : 'OAuth 2.0'
    case 'aws-sigv4':
      return 'AWS SigV4'
    case 'digest':
      return 'HTTP Digest'
    case 'oauth1':
      return 'OAuth 1.0a'
  }
}

function defaultAuthForScheme(scheme: string): AuthConfig {
  switch (scheme) {
    case 'inherit':
      return { type: 'inherit' }
    case 'bearer':
      return { type: 'bearer', token: '{{API_TOKEN}}' }
    case 'basic':
      return { type: 'basic', username: '', password: '' }
    case 'apikey':
      return { type: 'apikey', in: 'header', key: 'X-API-Key', value: '{{API_KEY}}' }
    case 'oauth2':
      return {
        type: 'oauth2',
        tokenUrl: 'https://auth.example.com/oauth/token',
        grantType: 'client_credentials',
        clientId: '{{OAUTH_CLIENT_ID}}',
        clientSecret: '{{OAUTH_CLIENT_SECRET}}',
        scope: ''
      }
    case 'aws-sigv4':
      return {
        type: 'aws-sigv4',
        accessKeyId: '{{AWS_ACCESS_KEY_ID}}',
        secretAccessKey: '{{AWS_SECRET_ACCESS_KEY}}',
        sessionToken: '',
        region: 'us-east-1',
        service: 'execute-api',
        unsignedPayload: false
      }
    case 'digest':
      return {
        type: 'digest',
        username: '',
        password: '{{DIGEST_PASSWORD}}',
        algorithm: 'SHA-256'
      }
    case 'oauth1':
      return {
        type: 'oauth1',
        consumerKey: '{{OAUTH1_CONSUMER_KEY}}',
        consumerSecret: '{{OAUTH1_CONSUMER_SECRET}}',
        token: '{{OAUTH1_TOKEN}}',
        tokenSecret: '{{OAUTH1_TOKEN_SECRET}}',
        signatureMethod: 'HMAC-SHA256'
      }
    default:
      return { type: 'none' }
  }
}

function formatJwtDuration(seconds: number): string {
  const abs = Math.abs(seconds)
  if (abs < 60) return `${abs}s`
  if (abs < 3600) return `${Math.round(abs / 60)}m`
  if (abs < 86400) return `${Math.round(abs / 3600)}h`
  return `${Math.round(abs / 86400)}d`
}

export function cancelPendingAuthFlows(
  scopeId: string,
  pkceMap: Map<string, PkcePendingState> = defaultPkcePendingByScope,
  deviceMap: Map<string, DevicePendingState> = defaultDevicePendingByScope
): void {
  const pkce = pkceMap.get(scopeId)
  if (pkce) {
    pkce.abort.abort()
    pkceMap.delete(scopeId)
  }
  const dev = deviceMap.get(scopeId)
  if (dev) {
    dev.abort?.abort()
    if (dev.pollTimer !== undefined) globalThis.clearTimeout(dev.pollTimer)
    deviceMap.delete(scopeId)
  }
  const tokenAbort = tokenFetchAbortByScope.get(scopeId)
  if (tokenAbort) {
    tokenAbort.abort()
    tokenFetchAbortByScope.delete(scopeId)
  }
}

export function cancelAllTokenFetches(): void {
  for (const [scopeId, abort] of tokenFetchAbortByScope.entries()) {
    abort.abort()
    tokenFetchAbortByScope.delete(scopeId)
  }
}

export function pruneJwtDrafts(keepScopes: Set<string>): void {
  for (const [scope, draft] of jwtDraftByScope.entries()) {
    if (!keepScopes.has(scope) && !draft.busy) {
      jwtDraftByScope.delete(scope)
    }
  }
}

function getJwtDraft(scopeId: string): JwtSignerDraft {
  let draft = jwtDraftByScope.get(scopeId)
  if (draft) {
    jwtDraftByScope.delete(scopeId)
    jwtDraftByScope.set(scopeId, draft)
    return draft
  }
  while (jwtDraftByScope.size >= MAX_JWT_DRAFTS) {
    let evicted = false
    for (const [oldScope, oldDraft] of jwtDraftByScope.entries()) {
      if (!oldDraft.busy) {
        jwtDraftByScope.delete(oldScope)
        evicted = true
        break
      }
    }
    if (!evicted) break
  }
  draft = {
    algorithm: 'HS256',
    secret: '{{JWT_SECRET}}',
    expiresInSec: '3600',
    payload: '{\n  "sub": "user_123",\n  "role": "developer"\n}',
    open: false,
    busy: false
  }
  jwtDraftByScope.set(scopeId, draft)
  return draft
}

function createLabeledInput(opts: {
  idPrefix: string
  label: string
  value: string
  placeholder: string
  mono?: boolean
  disabled?: boolean
  onInput: (value: string) => void
}): { group: HTMLDivElement; input: HTMLInputElement } {
  const id = nextUid(opts.idPrefix)
  const group = document.createElement('div')
  group.className = 'field-group'
  const lbl = document.createElement('label')
  lbl.htmlFor = id
  lbl.className = 'field-label'
  lbl.textContent = opts.label
  const input = document.createElement('input')
  input.id = id
  input.type = 'text'
  if (opts.mono) input.className = 'mono'
  input.value = opts.value
  input.placeholder = opts.placeholder
  input.disabled = Boolean(opts.disabled)
  input.addEventListener('input', () => opts.onInput(input.value))
  group.append(lbl, input)
  return { group, input }
}

/**
 * Shared Auth panel renderer for HTTP Editor and GraphQL Studio.
 * Supports all Milestone A AuthConfig variants, # @auth-default inheritance,
 * JWT inspector + signer RPC, OAuth 2.0 PKCE & Device Code flow, AWS SigV4, Digest, and OAuth 1.0a.
 */
export function renderAuthPanel(rawOpts: AuthPanelOptions): HTMLDivElement {
  const safeAuth =
    rawOpts.auth && typeof rawOpts.auth === 'object'
      ? rawOpts.auth
      : ({ type: 'none' } as AuthConfig)
  const opts: AuthPanelOptions = safeAuth === rawOpts.auth ? rawOpts : { ...rawOpts, auth: safeAuth }
  const wrap = document.createElement('div')
  wrap.className = 'stack'

  const locked = Boolean(opts.locked)
  const allowOAuth2 = opts.allowOAuth2 !== false
  const hasFileDefault = Boolean(opts.defaultAuth && opts.defaultAuth.type !== 'none')
  const showInheritOption =
    Boolean(opts.allowInherit && hasFileDefault) || opts.auth.type === 'inherit'
  const oauthStatusMap = opts.oauthStatusByScope ?? defaultOAuthStatusByScope
  const pkceMap = opts.pkcePendingByScope ?? defaultPkcePendingByScope
  const deviceMap = opts.devicePendingByScope ?? defaultDevicePendingByScope
  const getVars = () => opts.fileVariables?.() ?? {}
  const getEnv = () => opts.activeEnv?.()
  const rerender = () => opts.onRequestRerender?.()

  // # @auth-default inheritance status banner
  if (hasFileDefault && opts.defaultAuth) {
    const banner = document.createElement('div')
    banner.className = 'auth-default-banner'
    banner.append(createIcon('shield', 14))
    const msg = document.createElement('span')
    msg.className = 'grow'
    const defLabel = authSchemeLabel(opts.defaultAuth)
    msg.textContent =
      opts.auth.type === 'inherit'
        ? `Inheriting file # @auth-default (${defLabel})`
        : `File # @auth-default (${defLabel}) is overridden on this request`
    banner.append(msg)

    if (opts.auth.type !== 'inherit' && opts.allowInherit) {
      const useDefBtn = document.createElement('button')
      useDefBtn.type = 'button'
      useDefBtn.className = 'sm ghost'
      useDefBtn.textContent = 'Use File Default'
      useDefBtn.disabled = locked
      useDefBtn.addEventListener('click', () => {
        cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
        opts.onChange({ type: 'inherit' }, { rerender: true, coalesceMs: 0 })
      })
      banner.append(useDefBtn)
    }

    if (opts.onEditFileDefault) {
      const editDefBtn = document.createElement('button')
      editDefBtn.type = 'button'
      editDefBtn.className = 'sm ghost'
      editDefBtn.textContent = 'Edit Default'
      editDefBtn.addEventListener('click', () => opts.onEditFileDefault?.())
      banner.append(editDefBtn)
    }
    wrap.append(banner)
  }

  // Auth type selector
  const authTypeId = nextUid('auth-type')
  const typeGroup = document.createElement('div')
  typeGroup.className = 'field-group'
  const typeLbl = document.createElement('label')
  typeLbl.htmlFor = authTypeId
  typeLbl.className = 'field-label row'
  typeLbl.append(createIcon('lock', 12))
  const typeLblTxt = document.createElement('span')
  typeLblTxt.textContent = 'Auth Type'
  typeLbl.append(typeLblTxt)
  const sel = document.createElement('select')
  sel.id = authTypeId
  sel.disabled = locked

  const schemeChoices: [string, string][] = [
    ...(showInheritOption
      ? [['inherit', `Inherit File Default (${authSchemeLabel(opts.defaultAuth)})`] as [string, string]]
      : []),
    ['none', 'No Auth'],
    ['bearer', 'Bearer Token / JWT'],
    ['basic', 'Basic Auth'],
    ['apikey', 'API Key'],
    ...(allowOAuth2 ? [['oauth2', 'OAuth 2.0 (Token / PKCE / Device)'] as [string, string]] : []),
    ['aws-sigv4', 'AWS Signature v4'],
    ['digest', 'HTTP Digest Auth'],
    ['oauth1', 'OAuth 1.0a']
  ]

  for (const [val, text] of schemeChoices) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = text
    opt.selected = opts.auth.type === val
    sel.append(opt)
  }
  sel.addEventListener('change', () => {
    cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
    opts.onChange(defaultAuthForScheme(sel.value), { rerender: true, coalesceMs: 0 })
  })
  typeGroup.append(typeLbl, sel)
  wrap.append(typeGroup)

  // Shared literal-secret warning banner
  const rawWarn = document.createElement('div')
  rawWarn.className = 'field-warn'
  rawWarn.setAttribute('role', 'status')
  rawWarn.style.display = 'none'
  rawWarn.append(createIcon('alertTriangle', 14))
  const rawWarnTxt = document.createElement('span')
  rawWarnTxt.textContent =
    'Literal secret detected in file. Use {{SECRET_KEY}} from API Studio sidebar → Env/Import to keep credentials out of Git.'
  rawWarn.append(rawWarnTxt)
  const updateRawWarn = (...values: (string | undefined)[]) => {
    rawWarn.style.display = values.some((v) => v && looksLikeRawSecret(v)) ? '' : 'none'
  }

  const auth = opts.auth

  if (auth.type === 'inherit') {
    const info = document.createElement('div')
    info.className = 'inline-result'
    const row = document.createElement('div')
    row.className = 'row wrap'
    row.append(createIcon('shieldCheck', 14))
    const span = document.createElement('span')
    span.className = 'grow'
    span.textContent = opts.defaultAuth
      ? `Requests will authenticate using the file-level # @auth-default (${authSchemeLabel(opts.defaultAuth)}). Choose "No Auth" to explicitly opt out.`
      : 'No file-level # @auth-default is set yet. Configure one in the sidebar rail or pick a scheme above.'
    row.append(span)
    info.append(row)
    wrap.append(info)
  } else if (auth.type === 'bearer') {
    const tid = nextUid('bearer-tok')
    const g = document.createElement('div')
    g.className = 'field-group'
    const tl = document.createElement('label')
    tl.htmlFor = tid
    tl.className = 'field-label'
    tl.textContent = 'Bearer Token'

    const jwtPreviewSlot = document.createElement('div')
    const renderJwtInspector = (tokVal: string) => {
      jwtPreviewSlot.textContent = ''
      const decoded = decodeJwtPayloadSafe(tokVal)
      if (!decoded) return
      const cleanRaw = tokVal.trim().replace(/^Bearer\s+/i, '').trim()
      const sigPart = cleanRaw.split('.')[2] || ''
      jwtPreviewSlot.append(
        createJwtAnatomyCard(
          {
            header: decoded.header,
            payload: decoded.payload,
            signature: sigPart,
            expired: decoded.expired,
            ...(decoded.secondsRemaining !== undefined
              ? { expiresInSec: decoded.secondsRemaining }
              : {}),
            ...(typeof decoded.header.alg === 'string' ? { alg: decoded.header.alg } : {})
          },
          cleanRaw
        )
      )
    }

    const pw = createPasswordInput({
      id: tid,
      value: auth.token,
      placeholder: '{{API_TOKEN}} or eyJhbGci…',
      ariaLabel: 'Bearer token',
      disabled: locked,
      onInput: (val) => {
        opts.onChange({ type: 'bearer', token: val }, { rerender: false, coalesceMs: 450 })
        updateRawWarn(val)
        renderJwtInspector(val)
      }
    })
    updateRawWarn(auth.token)
    renderJwtInspector(auth.token)
    g.append(tl, pw.root)
    wrap.append(g, jwtPreviewSlot, rawWarn)

    // Progressive-disclosure JWT Signer calling auth.signJwt RPC
    const draft = getJwtDraft(opts.scopeId)
    const signerDetails = document.createElement('details')
    signerDetails.className = 'section-disclosure'
    signerDetails.open = draft.open

    const signerSum = document.createElement('summary')
    const chev = createIcon(draft.open ? 'chevronDown' : 'chevronRight', 13)
    const signerTitle = document.createElement('span')
    signerTitle.className = 'grow'
    signerTitle.textContent = 'JWT Signer (HS256 / RS256 / ES256)'
    signerSum.append(chev, createIcon('key', 13), signerTitle)
    signerDetails.addEventListener('toggle', () => {
      draft.open = signerDetails.open
      const nextChev = createIcon(draft.open ? 'chevronDown' : 'chevronRight', 13)
      if (signerSum.firstElementChild) signerSum.replaceChild(nextChev, signerSum.firstElementChild)
    })

    const signerBody = document.createElement('div')
    signerBody.className = 'section-body'

    const algRow = document.createElement('div')
    algRow.className = 'row wrap'

    const algId = nextUid('jwt-alg')
    const algGrp = document.createElement('div')
    algGrp.className = 'field-group'
    algGrp.style.flex = '1 1 110px'
    const algLbl = document.createElement('label')
    algLbl.htmlFor = algId
    algLbl.className = 'field-label'
    algLbl.textContent = 'Algorithm'
    const algSel = document.createElement('select')
    algSel.id = algId
    algSel.disabled = locked || draft.busy
    for (const a of JWT_ALGORITHMS) {
      const o = document.createElement('option')
      o.value = a
      o.textContent = a
      o.selected = a === draft.algorithm
      algSel.append(o)
    }
    algGrp.append(algLbl, algSel)

    const expId = nextUid('jwt-exp')
    const expGrp = document.createElement('div')
    expGrp.className = 'field-group'
    expGrp.style.flex = '1 1 110px'
    const expLbl = document.createElement('label')
    expLbl.htmlFor = expId
    expLbl.className = 'field-label'
    expLbl.textContent = 'Expires in (sec)'
    const expInp = document.createElement('input')
    expInp.id = expId
    expInp.type = 'number'
    expInp.min = '0'
    expInp.max = '31536000'
    expInp.step = '60'
    expInp.inputMode = 'numeric'
    expInp.value = draft.expiresInSec
    expInp.disabled = locked || draft.busy
    expInp.addEventListener('input', () => {
      draft.expiresInSec = expInp.value
    })
    expGrp.append(expLbl, expInp)
    algRow.append(algGrp, expGrp)

    const secSlot = document.createElement('div')
    const renderSecretControl = () => {
      secSlot.textContent = ''
      const isAsymmetric = draft.algorithm === 'RS256' || draft.algorithm === 'ES256'
      const sid = nextUid('jwt-sec')
      const sGrp = document.createElement('div')
      sGrp.className = 'field-group'
      const sLbl = document.createElement('label')
      sLbl.htmlFor = sid
      sLbl.className = 'field-label'
      sLbl.textContent = isAsymmetric ? 'Private Key (PEM or {{VAR}})' : 'Signing Secret (or {{JWT_SECRET}})'
      if (isAsymmetric) {
        const ta = document.createElement('textarea')
        ta.id = sid
        ta.className = 'code'
        ta.rows = 3
        ta.value = draft.secret
        ta.placeholder = '-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY----- or {{JWT_PRIVATE_KEY}}'
        ta.disabled = locked || draft.busy
        ta.addEventListener('input', () => {
          draft.secret = ta.value
        })
        sGrp.append(sLbl, ta)
      } else {
        const spw = createPasswordInput({
          id: sid,
          value: draft.secret,
          placeholder: '{{JWT_SECRET}}',
          ariaLabel: 'JWT signing secret',
          disabled: locked || draft.busy,
          onInput: (val) => {
            draft.secret = val
          }
        })
        sGrp.append(sLbl, spw.root)
      }
      secSlot.append(sGrp)
    }
    algSel.addEventListener('change', () => {
      draft.algorithm = algSel.value as JwtAlgorithm
      renderSecretControl()
    })
    renderSecretControl()

    const payId = nextUid('jwt-payload')
    const payGrp = document.createElement('div')
    payGrp.className = 'field-group'
    const payLbl = document.createElement('label')
    payLbl.htmlFor = payId
    payLbl.className = 'field-label'
    payLbl.textContent = 'Claims Payload (JSON)'
    const payTa = document.createElement('textarea')
    payTa.id = payId
    payTa.className = 'code'
    payTa.rows = 4
    payTa.value = draft.payload
    payTa.disabled = locked || draft.busy
    const payErr = document.createElement('div')
    payErr.className = 'field-error'
    payErr.setAttribute('role', 'alert')
    payErr.style.display = 'none'
    payTa.addEventListener('input', () => {
      draft.payload = payTa.value
      try {
        const parsed: unknown = JSON.parse(payTa.value)
        if (!isPlainRecord(parsed)) throw new Error('Payload must be a JSON object')
        payErr.style.display = 'none'
      } catch (err) {
        payErr.style.display = ''
        payErr.textContent = err instanceof Error ? err.message : 'Invalid JSON payload'
      }
    })
    payGrp.append(payLbl, payTa, payErr)

    const signActions = document.createElement('div')
    signActions.className = 'row wrap'

    const runSign = async (applyToBearer: boolean) => {
      if (draft.busy) return
      let parsedPayload: Record<string, unknown>
      try {
        const p: unknown = JSON.parse(draft.payload || '{}')
        if (!isPlainRecord(p)) throw new Error('JWT payload must be a JSON object.')
        parsedPayload = p
      } catch (err) {
        payErr.style.display = ''
        payErr.textContent = err instanceof Error ? err.message : 'Invalid JSON payload'
        payTa.focus()
        return
      }
      if (!draft.secret.trim()) {
        showToast('Enter a JWT signing secret or {{SECRET_KEY}} first.', 'warn')
        return
      }
      const expNum = Number(draft.expiresInSec)
      const expiresInSec = Number.isFinite(expNum) && expNum > 0 ? Math.round(expNum) : undefined
      const signedAlg = draft.algorithm
      draft.busy = true
      algSel.disabled = true
      applyBtn.disabled = true
      copyBtn.disabled = true
      try {
        const envName = getEnv()
        const signed = await orca.plugin.request('auth.signJwt', {
          algorithm: signedAlg,
          payload: parsedPayload,
          secret: draft.secret,
          ...(expiresInSec !== undefined ? { expiresInSec } : {}),
          fileVariables: getVars(),
          ...(envName ? { envName } : {})
        })
        if (applyToBearer && !locked) {
          if (!pw.input.isConnected) return
          pw.input.value = signed.token
          opts.onChange({ type: 'bearer', token: signed.token }, { rerender: false, coalesceMs: 0 })
          updateRawWarn(signed.token)
          renderJwtInspector(signed.token)
          showToast(`Signed ${signedAlg} JWT and applied to Bearer token`, 'ok')
        } else {
          await copyText(signed.token)
          showToast(`Signed ${signedAlg} JWT copied to clipboard`, 'ok')
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to sign JWT', 'err')
      } finally {
        draft.busy = false
        if (applyBtn.isConnected) {
          algSel.disabled = locked
          applyBtn.disabled = locked
          if (copyBtn.isConnected) copyBtn.disabled = false
        } else {
          rerender()
        }
      }
    }

    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.className = 'sm'
    applyBtn.disabled = locked || draft.busy
    applyBtn.append(createIcon('key', 13))
    const applyTxt = document.createElement('span')
    applyTxt.textContent = 'Sign & Apply to Bearer'
    applyBtn.append(applyTxt)
    applyBtn.addEventListener('click', () => void runSign(true))

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm ghost'
    copyBtn.disabled = draft.busy
    copyBtn.append(createIcon('copy', 13))
    const copyTxt = document.createElement('span')
    copyTxt.textContent = 'Sign & Copy'
    copyBtn.append(copyTxt)
    copyBtn.addEventListener('click', () => void runSign(false))

    signActions.append(applyBtn, copyBtn)
    signerBody.append(algRow, secSlot, payGrp, signActions)
    signerDetails.append(signerSum, signerBody)
    wrap.append(signerDetails)
  } else if (auth.type === 'basic') {
    const userField = createLabeledInput({
      idPrefix: 'basic-user',
      label: 'Username',
      value: auth.username,
      placeholder: 'Username',
      disabled: locked,
      onInput: (val) => {
        opts.onChange(
          { type: 'basic', username: val, password: pw.input.value },
          { rerender: false, coalesceMs: 450 }
        )
      }
    })

    const pid = nextUid('basic-pass')
    const pg = document.createElement('div')
    pg.className = 'field-group'
    const pl = document.createElement('label')
    pl.htmlFor = pid
    pl.className = 'field-label'
    pl.textContent = 'Password'
    const pw = createPasswordInput({
      id: pid,
      value: auth.password,
      placeholder: '{{PASSWORD}}',
      ariaLabel: 'Basic auth password',
      disabled: locked,
      onInput: (val) => {
        opts.onChange(
          { type: 'basic', username: userField.input.value, password: val },
          { rerender: false, coalesceMs: 450 }
        )
        updateRawWarn(val)
      }
    })
    updateRawWarn(auth.password)
    pg.append(pl, pw.root)
    wrap.append(userField.group, pg, rawWarn)
  } else if (auth.type === 'apikey') {
    const syncApiKey = (valOverride?: string) => {
      opts.onChange(
        {
          type: 'apikey',
          in: loc.value === 'query' ? 'query' : 'header',
          key: keyField.input.value,
          value: valOverride ?? pw.input.value
        },
        { rerender: false, coalesceMs: 450 }
      )
    }

    const keyField = createLabeledInput({
      idPrefix: 'ak-name',
      label: 'Key Name',
      value: auth.key,
      placeholder: 'X-API-Key',
      mono: true,
      disabled: locked,
      onInput: () => syncApiKey()
    })

    const vid = nextUid('ak-val')
    const vg = document.createElement('div')
    vg.className = 'field-group'
    const vl = document.createElement('label')
    vl.htmlFor = vid
    vl.className = 'field-label'
    vl.textContent = 'Key Value'
    const pw = createPasswordInput({
      id: vid,
      value: auth.value,
      placeholder: '{{API_KEY}}',
      ariaLabel: 'API key value',
      disabled: locked,
      onInput: (val) => {
        syncApiKey(val)
        updateRawWarn(val)
      }
    })
    vg.append(vl, pw.root)

    const lid = nextUid('ak-loc')
    const lg = document.createElement('div')
    lg.className = 'field-group'
    const ll = document.createElement('label')
    ll.htmlFor = lid
    ll.className = 'field-label'
    ll.textContent = 'Add To'
    const loc = document.createElement('select')
    loc.id = lid
    loc.disabled = locked
    for (const [val, txt] of [
      ['header', 'Header'],
      ['query', 'Query Parameter']
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = txt
      opt.selected = auth.in === val
      loc.append(opt)
    }
    loc.addEventListener('change', () => syncApiKey())
    lg.append(ll, loc)

    updateRawWarn(auth.value)
    wrap.append(keyField.group, vg, lg, rawWarn)
  } else if (auth.type === 'oauth2') {
    let liveOa: Extract<AuthConfig, { type: 'oauth2' }> = { ...auth }
    const syncOAuth = (
      patch: Partial<Extract<AuthConfig, { type: 'oauth2' }>>,
      shouldRerender = false
    ) => {
      liveOa = {
        ...liveOa,
        ...patch
      }
      opts.onChange(
        { ...liveOa },
        { rerender: shouldRerender, coalesceMs: shouldRerender ? 0 : 450 }
      )
    }

    const gtId = nextUid('oa-grant')
    const gtGrp = document.createElement('div')
    gtGrp.className = 'field-group'
    const gtLbl = document.createElement('label')
    gtLbl.htmlFor = gtId
    gtLbl.className = 'field-label'
    gtLbl.textContent = 'Grant Type'
    const gtSel = document.createElement('select')
    gtSel.id = gtId
    gtSel.disabled = locked
    for (const [v, t] of [
      ['client_credentials', 'Client Credentials'],
      ['refresh_token', 'Refresh Token'],
      ['authorization_code', 'Authorization Code (PKCE)'],
      ['device_code', 'Device Code (RFC 8628)']
    ]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      o.selected = liveOa.grantType === v
      gtSel.append(o)
    }
    gtSel.addEventListener('change', () => {
      cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
      const nextGrant =
        gtSel.value === 'refresh_token'
          ? 'refresh_token'
          : gtSel.value === 'authorization_code'
            ? 'authorization_code'
            : gtSel.value === 'device_code'
              ? 'device_code'
              : 'client_credentials'
      syncOAuth({ grantType: nextGrant }, true)
    })
    gtGrp.append(gtLbl, gtSel)
    wrap.append(gtGrp)

    if (liveOa.grantType === 'authorization_code') {
      const authUrlField = createLabeledInput({
        idPrefix: 'oa-aurl',
        label: 'Authorize URL',
        value: liveOa.authUrl || '',
        placeholder: 'https://auth.example.com/oauth/authorize',
        mono: true,
        disabled: locked,
        onInput: (val) => syncOAuth({ authUrl: val })
      })
      wrap.append(authUrlField.group)
    }

    if (liveOa.grantType === 'device_code') {
      const devUrlField = createLabeledInput({
        idPrefix: 'oa-durl',
        label: 'Device Authorization URL',
        value: liveOa.deviceAuthUrl || '',
        placeholder: 'https://auth.example.com/oauth/device/code',
        mono: true,
        disabled: locked,
        onInput: (val) => syncOAuth({ deviceAuthUrl: val })
      })
      wrap.append(devUrlField.group)
    }

    const tokenUrlField = createLabeledInput({
      idPrefix: 'oa-url',
      label: 'Token URL',
      value: liveOa.tokenUrl,
      placeholder: 'https://auth.example.com/oauth/token',
      mono: true,
      disabled: locked,
      onInput: (val) => syncOAuth({ tokenUrl: val })
    })

    const cidField = createLabeledInput({
      idPrefix: 'oa-cid',
      label: 'Client ID',
      value: liveOa.clientId,
      placeholder: '{{OAUTH_CLIENT_ID}}',
      mono: true,
      disabled: locked,
      onInput: (val) => syncOAuth({ clientId: val })
    })

    const csecId = nextUid('oa-csec')
    const csecGrp = document.createElement('div')
    csecGrp.className = 'field-group'
    const csecLbl = document.createElement('label')
    csecLbl.htmlFor = csecId
    csecLbl.className = 'field-label'
    csecLbl.textContent =
      liveOa.grantType === 'device_code' || liveOa.grantType === 'authorization_code'
        ? 'Client Secret (optional)'
        : 'Client Secret'
    const csecPw = createPasswordInput({
      id: csecId,
      value: liveOa.clientSecret,
      placeholder: '{{OAUTH_CLIENT_SECRET}}',
      ariaLabel: 'OAuth client secret',
      disabled: locked,
      onInput: (val) => {
        syncOAuth({ clientSecret: val })
        updateRawWarn(val, liveOa.refreshToken)
      }
    })
    csecGrp.append(csecLbl, csecPw.root)
    wrap.append(tokenUrlField.group, cidField.group, csecGrp)

    if (liveOa.grantType === 'authorization_code') {
      const redirField = createLabeledInput({
        idPrefix: 'oa-redir',
        label: 'Redirect URI (optional; blank = auto 127.0.0.1)',
        value: liveOa.redirectUri || '',
        placeholder: 'http://127.0.0.1:8787/callback',
        mono: true,
        disabled: locked,
        onInput: (val) => syncOAuth({ redirectUri: val })
      })
      wrap.append(redirField.group)
    }

    if (liveOa.grantType === 'refresh_token') {
      const rtId = nextUid('oa-rt')
      const rtGrp = document.createElement('div')
      rtGrp.className = 'field-group'
      const rtLbl = document.createElement('label')
      rtLbl.htmlFor = rtId
      rtLbl.className = 'field-label'
      rtLbl.textContent = 'Refresh Token'
      const rtPw = createPasswordInput({
        id: rtId,
        value: liveOa.refreshToken || '',
        placeholder: '{{OAUTH_REFRESH_TOKEN}}',
        ariaLabel: 'OAuth refresh token',
        disabled: locked,
        onInput: (val) => {
          syncOAuth({ refreshToken: val })
          updateRawWarn(liveOa.clientSecret, val)
        }
      })
      rtGrp.append(rtLbl, rtPw.root)
      wrap.append(rtGrp)
    }

    const scopeField = createLabeledInput({
      idPrefix: 'oa-scope',
      label: 'Scope (optional)',
      value: liveOa.scope || '',
      placeholder: 'read:items write:items',
      mono: true,
      disabled: locked,
      onInput: (val) => syncOAuth({ scope: val })
    })
    wrap.append(scopeField.group)

    const fetchRow = document.createElement('div')
    fetchRow.className = 'row wrap'

    if (liveOa.grantType === 'device_code') {
      const pendingDev = deviceMap.get(opts.scopeId)

      const pollOnce = async (state: DevicePendingState, _manual = false) => {
        if (state.polling) return
        if (deviceMap.get(opts.scopeId)?.sessionId !== state.sessionId) return
        if (state.pollTimer !== undefined) {
          globalThis.clearTimeout(state.pollTimer)
          state.pollTimer = undefined
        }
        if (Date.now() >= state.expiresAt) {
          cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
          showToast('Device authorization code expired. Start a new flow.', 'warn')
          rerender()
          return
        }
        state.polling = true
        rerender()
        try {
          const res = await orca.plugin.request('auth.pollOAuthDevice', {
            sessionId: state.sessionId
          })
          if (deviceMap.get(opts.scopeId)?.sessionId !== state.sessionId) return
          if (res.status === 'authorized') {
            cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
            oauthStatusMap.set(opts.scopeId, {
              expiresAt: res.expiresAt,
              expiresIn: res.expiresIn,
              fetchedAt: Date.now(),
              scope: res.scope
            })
            showToast(
              `Device sign-in complete${res.expiresIn ? ` (expires in ${Math.round(res.expiresIn / 60)}m)` : ''}`,
              'ok'
            )
            rerender()
            return
          }
          if (res.status === 'pending' || res.status === 'slow_down') {
            const nextSec = Math.max(2, res.intervalSec ?? state.intervalSec)
            state.intervalSec = nextSec
            state.polling = false
            state.statusMessage =
              res.status === 'slow_down'
                ? `Waiting for approval (backoff ${nextSec}s)…`
                : `Waiting for browser approval (polling every ${nextSec}s)…`
            if (state.pollTimer !== undefined) {
              globalThis.clearTimeout(state.pollTimer)
              state.pollTimer = undefined
            }
            state.pollTimer = globalThis.setTimeout(() => void pollOnce(state, false), nextSec * 1000)
            rerender()
            return
          }
          cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
          showToast(res.error || `Device sign-in ${res.status}`, 'err')
          rerender()
        } catch (err) {
          if (deviceMap.get(opts.scopeId)?.sessionId !== state.sessionId) return
          cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
          showToast(err instanceof Error ? err.message : 'Device polling failed', 'err')
          rerender()
        }
      }

      const startBtn = document.createElement('button')
      startBtn.type = 'button'
      startBtn.className = pendingDev && !pendingDev.starting ? 'sm danger' : 'sm primary'
      startBtn.textContent = pendingDev?.starting
        ? 'Starting…'
        : pendingDev
          ? 'Cancel Device Flow'
          : 'Start Device Flow'
      const startIcon = createIcon(
        pendingDev?.starting ? 'spinner' : pendingDev ? 'xCircle' : 'zap',
        13
      )
      startIcon.style.order = '-1'
      startBtn.append(startIcon)
      startBtn.disabled = locked || Boolean(pendingDev?.starting)
      startBtn.addEventListener('click', async () => {
        const curDev = deviceMap.get(opts.scopeId)
        if (curDev) {
          if (curDev.starting) return
          cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
          showToast('Device authorization cancelled.', 'info')
          rerender()
          return
        }
        if (!liveOa.deviceAuthUrl?.trim() || !liveOa.tokenUrl.trim()) {
          showToast('Enter both Device Authorization URL and Token URL first.', 'warn')
          return
        }
        const abort = new AbortController()
        const startingState: DevicePendingState = {
          sessionId: '',
          userCode: '',
          verificationUri: '',
          expiresAt: 0,
          intervalSec: 5,
          polling: false,
          starting: true,
          abort
        }
        deviceMap.set(opts.scopeId, startingState)
        startBtn.disabled = true
        startBtn.textContent = 'Starting…'
        try {
          const envName = getEnv()
          const started = await orca.plugin.request(
            'auth.startOAuthDevice',
            {
              deviceAuthUrl: liveOa.deviceAuthUrl,
              tokenUrl: liveOa.tokenUrl,
              clientId: liveOa.clientId,
              ...(liveOa.clientSecret ? { clientSecret: liveOa.clientSecret } : {}),
              ...(liveOa.scope ? { scope: liveOa.scope } : {}),
              ...(liveOa.audience ? { audience: liveOa.audience } : {}),
              fileVariables: getVars(),
              ...(envName ? { envName } : {})
            },
            { signal: abort.signal }
          )
          if (deviceMap.get(opts.scopeId) !== startingState || abort.signal.aborted) {
            return
          }
          const intervalSec = Math.max(2, started.intervalSec || 5)
          const devState: DevicePendingState = {
            sessionId: started.sessionId,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            ...(started.verificationUriComplete
              ? { verificationUriComplete: started.verificationUriComplete }
              : {}),
            expiresAt: Date.now() + Math.max(30, started.expiresIn || 600) * 1000,
            intervalSec,
            polling: false,
            statusMessage: `Waiting for browser approval (polling every ${intervalSec}s)…`
          }
          deviceMap.set(opts.scopeId, devState)
          devState.pollTimer = globalThis.setTimeout(
            () => void pollOnce(devState, false),
            intervalSec * 1000
          )
          rerender()
          showToast(`Enter code ${started.userCode} at ${started.verificationUri}`, 'info')
        } catch (err) {
          if (deviceMap.get(opts.scopeId) === startingState) {
            deviceMap.delete(opts.scopeId)
          }
          if (abort.signal.aborted) return
          showToast(err instanceof Error ? err.message : 'Could not start Device Flow', 'err')
          rerender()
        }
      })
      fetchRow.append(startBtn)

      if (pendingDev && !pendingDev.starting) {
        const pollBtn = document.createElement('button')
        pollBtn.type = 'button'
        pollBtn.className = 'sm'
        pollBtn.textContent = pendingDev.polling ? 'Polling…' : 'Poll Now'
        const pollIcon = createIcon(pendingDev.polling ? 'spinner' : 'refresh', 13)
        pollIcon.style.order = '-1'
        pollBtn.append(pollIcon)
        pollBtn.disabled = pendingDev.polling
        pollBtn.addEventListener('click', () => {
          if (pendingDev.polling) return
          if (pendingDev.pollTimer !== undefined) {
            globalThis.clearTimeout(pendingDev.pollTimer)
            pendingDev.pollTimer = undefined
          }
          void pollOnce(pendingDev, true)
        })
        fetchRow.append(pollBtn)
      }

      wrap.append(fetchRow)

      if (pendingDev && !pendingDev.starting) {
        const devBox = document.createElement('div')
        devBox.className = 'inline-result'
        devBox.setAttribute('aria-live', 'polite')

        const codeRow = document.createElement('div')
        codeRow.className = 'row wrap'
        const codeLbl = document.createElement('span')
        codeLbl.className = 'muted'
        codeLbl.textContent = 'User code:'
        const codeChip = document.createElement('code')
        codeChip.className = 'kbd-chip'
        codeChip.style.fontSize = '0.875rem'
        codeChip.style.fontWeight = '700'
        codeChip.textContent = pendingDev.userCode

        const copyCodeBtn = document.createElement('button')
        copyCodeBtn.type = 'button'
        copyCodeBtn.className = 'sm ghost'
        copyCodeBtn.append(createIcon('copy', 13))
        const ccTxt = document.createElement('span')
        ccTxt.textContent = 'Copy Code'
        copyCodeBtn.append(ccTxt)
        copyCodeBtn.addEventListener('click', async () => {
          await copyText(pendingDev.userCode)
          showToast('Device user code copied', 'ok')
        })

        const openVerifyBtn = document.createElement('button')
        openVerifyBtn.type = 'button'
        openVerifyBtn.className = 'sm'
        openVerifyBtn.append(createIcon('globe', 13))
        const ovTxt = document.createElement('span')
        ovTxt.textContent = 'Open Verification URL'
        openVerifyBtn.append(ovTxt)
        openVerifyBtn.addEventListener('click', async () => {
          const targetUrl = pendingDev.verificationUriComplete || pendingDev.verificationUri
          try {
            await orca.host.call('shell.openExternal', { url: targetUrl })
          } catch {
            await copyText(targetUrl)
            showToast('Verification URL copied — open it in your browser.', 'info')
          }
        })

        codeRow.append(codeLbl, codeChip, copyCodeBtn, openVerifyBtn)
        const statusLine = document.createElement('div')
        statusLine.className = 'muted'
        statusLine.style.fontSize = '0.75rem'
        statusLine.textContent =
          pendingDev.statusMessage || `Verify at ${pendingDev.verificationUri}`
        devBox.append(codeRow, statusLine)
        wrap.append(devBox)
      }
    } else if (liveOa.grantType === 'authorization_code') {
      const pendingPkce = pkceMap.get(opts.scopeId)
      const pkceBtn = document.createElement('button')
      pkceBtn.type = 'button'
      pkceBtn.className = pendingPkce ? 'sm danger' : 'sm primary'
      pkceBtn.textContent = pendingPkce
        ? pendingPkce.starting
          ? 'Starting…'
          : 'Cancel Sign-In'
        : 'Sign In (Browser PKCE)'
      const pkceIcon = createIcon(
        pendingPkce?.starting ? 'spinner' : pendingPkce ? 'xCircle' : 'externalLink',
        13
      )
      pkceIcon.style.order = '-1'
      pkceBtn.append(pkceIcon)
      pkceBtn.disabled = locked || Boolean(pendingPkce?.starting)
      pkceBtn.addEventListener('click', async () => {
        const existing = pkceMap.get(opts.scopeId)
        if (existing) {
          if (existing.starting) return
          cancelPendingAuthFlows(opts.scopeId, pkceMap, deviceMap)
          rerender()
          return
        }
        const abort = new AbortController()
        pkceMap.set(opts.scopeId, {
          authorizeUrl: '',
          callbackUrl: '',
          abort,
          starting: true
        })
        rerender()
        try {
          const envName = getEnv()
          const started = await orca.plugin.request('auth.startOAuthPkce', {
            authUrl: liveOa.authUrl || '',
            tokenUrl: liveOa.tokenUrl,
            clientId: liveOa.clientId,
            clientSecret: liveOa.clientSecret,
            ...(liveOa.redirectUri ? { redirectUri: liveOa.redirectUri } : {}),
            ...(liveOa.scope ? { scope: liveOa.scope } : {}),
            ...(liveOa.audience ? { audience: liveOa.audience } : {}),
            fileVariables: getVars(),
            ...(envName ? { envName } : {})
          })
          const awaitPromise = orca.plugin.request(
            'auth.awaitOAuthPkce',
            { sessionId: started.sessionId },
            { signal: abort.signal, timeoutMs: 120_000 }
          )
          if (abort.signal.aborted) {
            await awaitPromise.catch(() => undefined)
            return
          }
          pkceMap.set(opts.scopeId, {
            authorizeUrl: started.authorizeUrl,
            callbackUrl: started.callbackUrl,
            abort,
            starting: false
          })
          rerender()
          try {
            await orca.host.call('shell.openExternal', { url: started.authorizeUrl })
          } catch {
            await copyText(started.authorizeUrl)
            showToast('Authorize URL copied — open it in your browser to finish sign-in.', 'info')
          }
          const tok = await awaitPromise
          oauthStatusMap.set(opts.scopeId, {
            expiresAt: tok.expiresAt,
            expiresIn: tok.expiresIn,
            fetchedAt: Date.now(),
            scope: tok.scope
          })
          showToast(
            `PKCE sign-in complete${tok.expiresIn ? ` (expires in ${Math.round(tok.expiresIn / 60)}m)` : ''}`,
            'ok'
          )
        } catch (err) {
          if (abort.signal.aborted) {
            showToast('PKCE sign-in cancelled.', 'info')
          } else {
            showToast(err instanceof Error ? err.message : 'PKCE sign-in failed', 'err')
          }
        } finally {
          if (pkceMap.get(opts.scopeId)?.abort === abort) {
            pkceMap.delete(opts.scopeId)
          }
          rerender()
        }
      })
      fetchRow.append(pkceBtn)

      if (pendingPkce && pendingPkce.authorizeUrl) {
        const openBtn = document.createElement('button')
        openBtn.type = 'button'
        openBtn.className = 'sm ghost'
        openBtn.textContent = 'Open URL'
        const openIcon = createIcon('externalLink', 12)
        openIcon.style.order = '-1'
        openBtn.append(openIcon)
        openBtn.addEventListener('click', async () => {
          try {
            await orca.host.call('shell.openExternal', { url: pendingPkce.authorizeUrl })
          } catch {
            await copyText(pendingPkce.authorizeUrl)
            showToast('Authorize URL copied to clipboard', 'ok')
          }
        })
        const cpBtn = document.createElement('button')
        cpBtn.type = 'button'
        cpBtn.className = 'sm ghost'
        cpBtn.textContent = 'Copy URL'
        const cpIcon = createIcon('copy', 12)
        cpIcon.style.order = '-1'
        cpBtn.append(cpIcon)
        cpBtn.addEventListener('click', async () => {
          await copyText(pendingPkce.authorizeUrl)
          showToast('Authorize URL copied to clipboard', 'ok')
        })
        fetchRow.append(openBtn, cpBtn)
      }
      wrap.append(fetchRow)
    } else {
      const fetchBtn = document.createElement('button')
      fetchBtn.type = 'button'
      fetchBtn.className = 'sm'
      fetchBtn.textContent = 'Fetch Token Now'
      const fetchIcon = createIcon('key', 13)
      fetchIcon.style.order = '-1'
      fetchBtn.append(fetchIcon)
      fetchBtn.disabled = locked
      fetchBtn.addEventListener('click', async () => {
        tokenFetchAbortByScope.get(opts.scopeId)?.abort()
        const abort = new AbortController()
        tokenFetchAbortByScope.set(opts.scopeId, abort)
        fetchBtn.disabled = true
        try {
          const envName = getEnv()
          const tok = await orca.plugin.request(
            'auth.fetchOAuthToken',
            {
              tokenUrl: liveOa.tokenUrl,
              grantType: liveOa.grantType === 'refresh_token' ? 'refresh_token' : 'client_credentials',
              clientId: liveOa.clientId,
              clientSecret: liveOa.clientSecret,
              ...(liveOa.refreshToken ? { refreshToken: liveOa.refreshToken } : {}),
              ...(liveOa.scope ? { scope: liveOa.scope } : {}),
              ...(liveOa.audience ? { audience: liveOa.audience } : {}),
              fileVariables: getVars(),
              ...(envName ? { envName } : {})
            },
            { signal: abort.signal, timeoutMs: 120_000 }
          )
          if (abort.signal.aborted || tokenFetchAbortByScope.get(opts.scopeId) !== abort) return
          oauthStatusMap.set(opts.scopeId, {
            expiresAt: tok.expiresAt,
            expiresIn: tok.expiresIn,
            fetchedAt: Date.now(),
            scope: tok.scope
          })
          showToast(
            `OAuth token cached${tok.expiresIn ? ` (expires in ${Math.round(tok.expiresIn / 60)}m)` : ''}`,
            'ok'
          )
          rerender()
        } catch (err) {
          if (abort.signal.aborted || tokenFetchAbortByScope.get(opts.scopeId) !== abort) return
          showToast(err instanceof Error ? err.message : 'OAuth token fetch failed', 'err')
        } finally {
          if (tokenFetchAbortByScope.get(opts.scopeId) === abort) {
            tokenFetchAbortByScope.delete(opts.scopeId)
          }
          if (fetchBtn.isConnected) fetchBtn.disabled = locked
        }
      })
      fetchRow.append(fetchBtn)
      wrap.append(fetchRow)
    }

    const tokInfo = oauthStatusMap.get(opts.scopeId)
    if (tokInfo?.expiresAt) {
      const remSec = Math.floor((tokInfo.expiresAt - Date.now()) / 1000)
      const expired = remSec <= 0
      const totalSec =
        tokInfo.expiresIn && tokInfo.expiresIn > 0
          ? tokInfo.expiresIn
          : tokInfo.fetchedAt && tokInfo.expiresAt > tokInfo.fetchedAt
            ? Math.max(60, Math.round((tokInfo.expiresAt - tokInfo.fetchedAt) / 1000))
            : 3600
      const pctLeft = expired ? 0 : Math.min(100, Math.max(3, (remSec / totalSec) * 100))
      const toneClass = expired ? 'is-err' : pctLeft < 20 ? 'is-warn' : 'is-ok'

      const ttlCard = document.createElement('div')
      ttlCard.className = 'oauth-ttl-card inline-result'

      const ttlHead = document.createElement('div')
      ttlHead.className = 'row wrap'

      const statusB = document.createElement('span')
      statusB.className = `badge ${expired ? 'st-5xx' : pctLeft < 20 ? 'st-4xx' : 'st-2xx'}`
      statusB.append(
        createIcon(expired ? 'xCircle' : pctLeft < 20 ? 'alertTriangle' : 'checkCircle', 11)
      )
      const statusTxt = document.createElement('span')
      statusTxt.textContent = expired
        ? 'Token expired'
        : `Token cached · ${formatJwtDuration(remSec)} left`
      statusB.append(statusTxt)
      ttlHead.append(statusB)

      if (tokInfo.scope) {
        const sc = document.createElement('span')
        sc.className = 'mono muted truncate'
        sc.style.fontSize = '0.75rem'
        sc.title = `Scope: ${tokInfo.scope}`
        sc.textContent = `scope: ${tokInfo.scope}`
        ttlHead.append(sc)
      }

      const track = document.createElement('div')
      track.className = 'tls-bar-track'
      track.setAttribute('role', 'progressbar')
      track.setAttribute('aria-label', 'OAuth 2.0 token time remaining')
      track.setAttribute('aria-valuemin', '0')
      track.setAttribute('aria-valuemax', '100')
      track.setAttribute('aria-valuenow', String(Math.round(pctLeft)))
      const fill = document.createElement('div')
      fill.className = `tls-bar-fill ${toneClass}`
      fill.style.inlineSize = `${pctLeft.toFixed(1)}%`
      track.append(fill)

      ttlCard.append(ttlHead, track)
      wrap.append(ttlCard)
    }

    updateRawWarn(liveOa.clientSecret, liveOa.refreshToken)
    wrap.append(rawWarn)
  } else if (auth.type === 'aws-sigv4') {
    const awsHead = document.createElement('div')
    awsHead.className = 'row muted'
    awsHead.style.fontSize = '0.75rem'
    awsHead.append(createIcon('cloud', 13))
    const awsHeadTxt = document.createElement('span')
    awsHeadTxt.textContent = 'AWS Signature Version 4 (HMAC-SHA256 canonical signing)'
    awsHead.append(awsHeadTxt)
    wrap.append(awsHead)

    let liveAws: Extract<AuthConfig, { type: 'aws-sigv4' }> = { ...auth }
    const syncAws = (
      patch: Partial<Extract<AuthConfig, { type: 'aws-sigv4' }>>,
      coalesceMs = 450
    ) => {
      liveAws = { ...liveAws, ...patch }
      opts.onChange({ ...liveAws }, { rerender: false, coalesceMs })
      updateRawWarn(liveAws.secretAccessKey, liveAws.sessionToken)
    }

    const akField = createLabeledInput({
      idPrefix: 'aws-ak',
      label: 'Access Key ID',
      value: liveAws.accessKeyId,
      placeholder: '{{AWS_ACCESS_KEY_ID}}',
      mono: true,
      disabled: locked,
      onInput: (val) => syncAws({ accessKeyId: val })
    })

    const skId = nextUid('aws-sk')
    const skGrp = document.createElement('div')
    skGrp.className = 'field-group'
    const skLbl = document.createElement('label')
    skLbl.htmlFor = skId
    skLbl.className = 'field-label'
    skLbl.textContent = 'Secret Access Key'
    const skPw = createPasswordInput({
      id: skId,
      value: liveAws.secretAccessKey,
      placeholder: '{{AWS_SECRET_ACCESS_KEY}}',
      ariaLabel: 'AWS secret access key',
      disabled: locked,
      onInput: (val) => syncAws({ secretAccessKey: val })
    })
    skGrp.append(skLbl, skPw.root)

    const stId = nextUid('aws-st')
    const stGrp = document.createElement('div')
    stGrp.className = 'field-group'
    const stLbl = document.createElement('label')
    stLbl.htmlFor = stId
    stLbl.className = 'field-label'
    stLbl.textContent = 'Session Token (optional)'
    const stPw = createPasswordInput({
      id: stId,
      value: liveAws.sessionToken || '',
      placeholder: '{{AWS_SESSION_TOKEN}}',
      ariaLabel: 'AWS session token',
      disabled: locked,
      onInput: (val) => syncAws({ sessionToken: val })
    })
    stGrp.append(stLbl, stPw.root)

    const geoRow = document.createElement('div')
    geoRow.className = 'row wrap'
    const regField = createLabeledInput({
      idPrefix: 'aws-reg',
      label: 'Region',
      value: liveAws.region,
      placeholder: 'us-east-1',
      mono: true,
      disabled: locked,
      onInput: (val) => syncAws({ region: val })
    })
    regField.group.style.flex = '1 1 120px'

    const svcField = createLabeledInput({
      idPrefix: 'aws-svc',
      label: 'Service',
      value: liveAws.service,
      placeholder: 'execute-api or s3',
      mono: true,
      disabled: locked,
      onInput: (val) => syncAws({ service: val })
    })
    svcField.group.style.flex = '1 1 120px'
    geoRow.append(regField.group, svcField.group)

    const unsRow = document.createElement('div')
    unsRow.className = 'row'
    const unsCb = document.createElement('input')
    unsCb.type = 'checkbox'
    unsCb.checked = Boolean(liveAws.unsignedPayload)
    unsCb.disabled = locked
    const unsWrap = createCheckboxHitbox(unsCb, 'Use UNSIGNED-PAYLOAD header for AWS SigV4')
    const unsLbl = document.createElement('span')
    unsLbl.className = 'muted'
    unsLbl.style.fontSize = '0.75rem'
    unsLbl.textContent = 'Send X-Amz-Content-Sha256: UNSIGNED-PAYLOAD (common for S3 uploads)'
    unsCb.addEventListener('change', () => {
      syncAws({ unsignedPayload: unsCb.checked }, 0)
    })
    unsRow.append(unsWrap, unsLbl)

    updateRawWarn(liveAws.secretAccessKey, liveAws.sessionToken)
    wrap.append(akField.group, skGrp, stGrp, geoRow, unsRow, rawWarn)
  } else if (auth.type === 'digest') {
    const digHead = document.createElement('div')
    digHead.className = 'row muted'
    digHead.style.fontSize = '0.75rem'
    digHead.append(createIcon('shield', 13))
    const digHeadTxt = document.createElement('span')
    digHeadTxt.textContent = 'RFC 7616 HTTP Digest Challenge-Response'
    digHead.append(digHeadTxt)
    wrap.append(digHead)

    let liveDigest: Extract<AuthConfig, { type: 'digest' }> = { ...auth }
    const syncDigest = (
      patch: Partial<Extract<AuthConfig, { type: 'digest' }>>,
      coalesceMs = 450
    ) => {
      liveDigest = { ...liveDigest, ...patch }
      opts.onChange({ ...liveDigest }, { rerender: false, coalesceMs })
      updateRawWarn(liveDigest.password)
    }

    const userField = createLabeledInput({
      idPrefix: 'dig-user',
      label: 'Username',
      value: liveDigest.username,
      placeholder: 'Username',
      disabled: locked,
      onInput: (val) => syncDigest({ username: val })
    })

    const pid = nextUid('dig-pass')
    const pg = document.createElement('div')
    pg.className = 'field-group'
    const pl = document.createElement('label')
    pl.htmlFor = pid
    pl.className = 'field-label'
    pl.textContent = 'Password'
    const pw = createPasswordInput({
      id: pid,
      value: liveDigest.password,
      placeholder: '{{DIGEST_PASSWORD}}',
      ariaLabel: 'Digest auth password',
      disabled: locked,
      onInput: (val) => syncDigest({ password: val })
    })
    pg.append(pl, pw.root)

    const algId = nextUid('dig-alg')
    const algGrp = document.createElement('div')
    algGrp.className = 'field-group'
    const algLbl = document.createElement('label')
    algLbl.htmlFor = algId
    algLbl.className = 'field-label'
    algLbl.textContent = 'Hash Algorithm'
    const algSel = document.createElement('select')
    algSel.id = algId
    algSel.disabled = locked
    for (const a of ['SHA-256', 'MD5'] as const) {
      const o = document.createElement('option')
      o.value = a
      o.textContent = a
      o.selected = (liveDigest.algorithm || 'SHA-256') === a
      algSel.append(o)
    }
    algSel.addEventListener('change', () => {
      syncDigest({ algorithm: algSel.value === 'MD5' ? 'MD5' : 'SHA-256' }, 0)
    })
    algGrp.append(algLbl, algSel)

    updateRawWarn(liveDigest.password)
    wrap.append(userField.group, pg, algGrp, rawWarn)
  } else if (auth.type === 'oauth1') {
    const o1Head = document.createElement('div')
    o1Head.className = 'row muted'
    o1Head.style.fontSize = '0.75rem'
    o1Head.append(createIcon('shieldCheck', 13))
    const o1HeadTxt = document.createElement('span')
    o1HeadTxt.textContent = 'RFC 5849 OAuth 1.0a Request Signing'
    o1Head.append(o1HeadTxt)
    wrap.append(o1Head)

    let liveOAuth1: Extract<AuthConfig, { type: 'oauth1' }> = { ...auth }
    const syncOAuth1 = (
      patch: Partial<Extract<AuthConfig, { type: 'oauth1' }>>,
      coalesceMs = 450
    ) => {
      liveOAuth1 = { ...liveOAuth1, ...patch }
      opts.onChange({ ...liveOAuth1 }, { rerender: false, coalesceMs })
      updateRawWarn(liveOAuth1.consumerSecret, liveOAuth1.tokenSecret)
    }

    const ckField = createLabeledInput({
      idPrefix: 'o1-ck',
      label: 'Consumer Key',
      value: liveOAuth1.consumerKey,
      placeholder: '{{OAUTH1_CONSUMER_KEY}}',
      mono: true,
      disabled: locked,
      onInput: (val) => syncOAuth1({ consumerKey: val })
    })

    const csId = nextUid('o1-cs')
    const csGrp = document.createElement('div')
    csGrp.className = 'field-group'
    const csLbl = document.createElement('label')
    csLbl.htmlFor = csId
    csLbl.className = 'field-label'
    csLbl.textContent = 'Consumer Secret'
    const csPw = createPasswordInput({
      id: csId,
      value: liveOAuth1.consumerSecret,
      placeholder: '{{OAUTH1_CONSUMER_SECRET}}',
      ariaLabel: 'OAuth 1.0a consumer secret',
      disabled: locked,
      onInput: (val) => syncOAuth1({ consumerSecret: val })
    })
    csGrp.append(csLbl, csPw.root)

    const tkField = createLabeledInput({
      idPrefix: 'o1-tk',
      label: 'Access Token (optional)',
      value: liveOAuth1.token || '',
      placeholder: '{{OAUTH1_TOKEN}}',
      mono: true,
      disabled: locked,
      onInput: (val) => syncOAuth1({ token: val })
    })

    const tsId = nextUid('o1-ts')
    const tsGrp = document.createElement('div')
    tsGrp.className = 'field-group'
    const tsLbl = document.createElement('label')
    tsLbl.htmlFor = tsId
    tsLbl.className = 'field-label'
    tsLbl.textContent = 'Token Secret (optional)'
    const tsPw = createPasswordInput({
      id: tsId,
      value: liveOAuth1.tokenSecret || '',
      placeholder: '{{OAUTH1_TOKEN_SECRET}}',
      ariaLabel: 'OAuth 1.0a token secret',
      disabled: locked,
      onInput: (val) => syncOAuth1({ tokenSecret: val })
    })
    tsGrp.append(tsLbl, tsPw.root)

    const sigId = nextUid('o1-sig')
    const sigGrp = document.createElement('div')
    sigGrp.className = 'field-group'
    const sigLbl = document.createElement('label')
    sigLbl.htmlFor = sigId
    sigLbl.className = 'field-label'
    sigLbl.textContent = 'Signature Method'
    const sigSel = document.createElement('select')
    sigSel.id = sigId
    sigSel.disabled = locked
    for (const m of ['HMAC-SHA256', 'HMAC-SHA1'] as const) {
      const o = document.createElement('option')
      o.value = m
      o.textContent = m
      o.selected = (liveOAuth1.signatureMethod || 'HMAC-SHA1') === m
      sigSel.append(o)
    }
    sigSel.addEventListener('change', () => {
      syncOAuth1(
        {
          signatureMethod: sigSel.value === 'HMAC-SHA256' ? 'HMAC-SHA256' : 'HMAC-SHA1'
        },
        0
      )
    })
    sigGrp.append(sigLbl, sigSel)

    updateRawWarn(liveOAuth1.consumerSecret, liveOAuth1.tokenSecret)
    wrap.append(ckField.group, csGrp, tkField.group, tsGrp, sigGrp, rawWarn)
  }

  const tip = document.createElement('p')
  tip.className = 'muted'
  tip.style.margin = '4px 0 0'
  tip.textContent =
    opts.tipText ||
    'Tip: Store real secrets as {{SECRET_KEY}} in API Studio sidebar → Env/Import. Authorization headers, SigV4 signatures, OAuth tokens, and API keys are automatically redacted from History and Agent briefs.'
  wrap.append(tip)

  return wrap
}

/**
 * Progressive-disclosure `# @auth-default` rail bar for configuring file-level auth inheritance.
 */
export function renderFileDefaultAuthBar(
  doc: HttpDocument,
  onChange: (nextDefault: EffectiveAuthConfig | undefined) => void,
  opts?: FileDefaultAuthBarOptions
): HTMLDivElement {
  const locked = Boolean(opts?.locked)
  let expanded = opts?.expanded ?? defaultRailAuthExpanded
  const panelId = nextUid('file-default-auth-panel')

  const bar = document.createElement('div')
  bar.style.cssText = 'border-block-start:1px solid var(--as-border);padding:6px 8px;'

  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = 'ghost sm'
  toggleBtn.style.cssText = 'inline-size:100%;justify-content:space-between;'
  toggleBtn.setAttribute('aria-expanded', String(expanded))
  toggleBtn.setAttribute('aria-controls', panelId)

  const left = document.createElement('span')
  left.className = 'row'
  left.append(
    createIcon(expanded ? 'chevronDown' : 'chevronRight', 13),
    createIcon('shield', 13)
  )
  const lbl = document.createElement('span')
  lbl.textContent = 'File Auth'
  left.append(lbl)

  const curDef = doc.defaultAuth
  const statusBadge = document.createElement('span')
  statusBadge.className = `badge ${curDef && curDef.type !== 'none' ? 'm-PUT' : 'm-HEAD'}`
  statusBadge.textContent = curDef && curDef.type !== 'none' ? authSchemeLabel(curDef) : 'None'

  toggleBtn.append(left, statusBadge)
  toggleBtn.addEventListener('click', () => {
    const next = !expanded
    expanded = next
    defaultRailAuthExpanded = next
    if (opts?.onToggle) {
      opts.onToggle(next)
    } else {
      bodyBox.hidden = !next
      toggleBtn.setAttribute('aria-expanded', String(next))
      const nextChev = createIcon(next ? 'chevronDown' : 'chevronRight', 13)
      if (left.firstElementChild) left.replaceChild(nextChev, left.firstElementChild)
    }
  })
  bar.append(toggleBtn)

  const bodyBox = document.createElement('div')
  bodyBox.id = panelId
  bodyBox.className = 'stack-sm'
  bodyBox.style.cssText = 'margin-block-start:6px;max-block-size:210px;overflow:auto;'
  bodyBox.hidden = !expanded

  const schemeId = nextUid('rail-def-auth')
  const schemeSel = document.createElement('select')
  schemeSel.id = schemeId
  schemeSel.setAttribute('aria-label', 'File default auth scheme (# @auth-default)')
  schemeSel.disabled = locked
  const currentType = curDef?.type || 'none'
  for (const [val, text] of [
    ['none', 'No File Default'],
    ['bearer', 'Bearer Token'],
    ['basic', 'Basic Auth'],
    ['apikey', 'API Key'],
    ['oauth2', 'OAuth 2.0'],
    ['aws-sigv4', 'AWS SigV4'],
    ['digest', 'HTTP Digest'],
    ['oauth1', 'OAuth 1.0a']
  ]) {
    const o = document.createElement('option')
    o.value = val
    o.textContent = text
    o.selected = currentType === val
    schemeSel.append(o)
  }
  schemeSel.addEventListener('change', () => {
    const chosen = schemeSel.value
    if (chosen === 'none') {
      onChange(undefined)
    } else {
      const nextAuth = defaultAuthForScheme(chosen)
      if (nextAuth.type !== 'inherit') onChange(nextAuth)
    }
  })
  bodyBox.append(schemeSel)

  if (curDef && curDef.type !== 'none') {
    let liveDef: EffectiveAuthConfig = { ...curDef }
    const emitDef = (next: EffectiveAuthConfig) => {
      liveDef = next
      onChange({ ...next })
    }
    const fieldsHost = document.createElement('div')
    fieldsHost.className = 'stack-sm'

    if (liveDef.type === 'bearer') {
      const pw = createPasswordInput({
        value: liveDef.token,
        placeholder: '{{API_TOKEN}}',
        ariaLabel: 'Default bearer token',
        disabled: locked,
        onInput: (val) => emitDef({ type: 'bearer', token: val })
      })
      fieldsHost.append(pw.root)
    } else if (liveDef.type === 'basic') {
      const u = document.createElement('input')
      u.type = 'text'
      u.value = liveDef.username
      u.placeholder = 'Username'
      u.setAttribute('aria-label', 'Default basic username')
      u.disabled = locked
      const pw = createPasswordInput({
        value: liveDef.password,
        placeholder: '{{PASSWORD}}',
        ariaLabel: 'Default basic password',
        disabled: locked,
        onInput: (val) => emitDef({ type: 'basic', username: u.value, password: val })
      })
      u.addEventListener('input', () =>
        emitDef({ type: 'basic', username: u.value, password: pw.input.value })
      )
      fieldsHost.append(u, pw.root)
    } else if (liveDef.type === 'apikey') {
      const baseAk = liveDef
      const k = document.createElement('input')
      k.type = 'text'
      k.className = 'mono'
      k.value = baseAk.key
      k.placeholder = 'X-API-Key'
      k.setAttribute('aria-label', 'Default API key header name')
      k.disabled = locked
      const pw = createPasswordInput({
        value: baseAk.value,
        placeholder: '{{API_KEY}}',
        ariaLabel: 'Default API key value',
        disabled: locked,
        onInput: (val) => emitDef({ ...baseAk, key: k.value, value: val })
      })
      k.addEventListener('input', () =>
        emitDef({ ...baseAk, key: k.value, value: pw.input.value })
      )
      fieldsHost.append(k, pw.root)
    } else if (liveDef.type === 'aws-sigv4') {
      let awsDef = { ...liveDef }
      const ak = document.createElement('input')
      ak.type = 'text'
      ak.className = 'mono'
      ak.value = awsDef.accessKeyId
      ak.placeholder = '{{AWS_ACCESS_KEY_ID}}'
      ak.setAttribute('aria-label', 'Default AWS Access Key ID')
      ak.disabled = locked
      const sk = createPasswordInput({
        value: awsDef.secretAccessKey,
        placeholder: '{{AWS_SECRET_ACCESS_KEY}}',
        ariaLabel: 'Default AWS Secret Access Key',
        disabled: locked,
        onInput: (val) => {
          awsDef = { ...awsDef, secretAccessKey: val }
          emitDef(awsDef)
        }
      })
      const reg = document.createElement('input')
      reg.type = 'text'
      reg.className = 'mono'
      reg.value = awsDef.region
      reg.placeholder = 'us-east-1'
      reg.setAttribute('aria-label', 'Default AWS Region')
      reg.disabled = locked
      const svc = document.createElement('input')
      svc.type = 'text'
      svc.className = 'mono'
      svc.value = awsDef.service
      svc.placeholder = 'execute-api'
      svc.setAttribute('aria-label', 'Default AWS Service')
      svc.disabled = locked
      ak.addEventListener('input', () => {
        awsDef = { ...awsDef, accessKeyId: ak.value }
        emitDef(awsDef)
      })
      reg.addEventListener('input', () => {
        awsDef = { ...awsDef, region: reg.value }
        emitDef(awsDef)
      })
      svc.addEventListener('input', () => {
        awsDef = { ...awsDef, service: svc.value }
        emitDef(awsDef)
      })
      fieldsHost.append(ak, sk.root, reg, svc)
    } else if (liveDef.type === 'digest') {
      const digDef = liveDef
      const u = document.createElement('input')
      u.type = 'text'
      u.value = digDef.username
      u.placeholder = 'Username'
      u.setAttribute('aria-label', 'Default digest username')
      u.disabled = locked
      const pw = createPasswordInput({
        value: digDef.password,
        placeholder: '{{DIGEST_PASSWORD}}',
        ariaLabel: 'Default digest password',
        disabled: locked,
        onInput: (val) => emitDef({ ...digDef, username: u.value, password: val })
      })
      u.addEventListener('input', () =>
        emitDef({ ...digDef, username: u.value, password: pw.input.value })
      )
      fieldsHost.append(u, pw.root)
    } else if (liveDef.type === 'oauth1') {
      let o1Def = { ...liveDef }
      const ck = document.createElement('input')
      ck.type = 'text'
      ck.className = 'mono'
      ck.value = o1Def.consumerKey
      ck.placeholder = '{{OAUTH1_CONSUMER_KEY}}'
      ck.setAttribute('aria-label', 'Default OAuth1 consumer key')
      ck.disabled = locked
      const cs = createPasswordInput({
        value: o1Def.consumerSecret,
        placeholder: '{{OAUTH1_CONSUMER_SECRET}}',
        ariaLabel: 'Default OAuth1 consumer secret',
        disabled: locked,
        onInput: (val) => {
          o1Def = { ...o1Def, consumerSecret: val }
          emitDef(o1Def)
        }
      })
      ck.addEventListener('input', () => {
        o1Def = { ...o1Def, consumerKey: ck.value }
        emitDef(o1Def)
      })
      fieldsHost.append(ck, cs.root)
    } else if (liveDef.type === 'oauth2') {
      let oaDef = { ...liveDef }
      const url = document.createElement('input')
      url.type = 'text'
      url.className = 'mono'
      url.value = oaDef.tokenUrl
      url.placeholder = 'Token URL'
      url.setAttribute('aria-label', 'Default OAuth2 token URL')
      url.disabled = locked
      const cid = document.createElement('input')
      cid.type = 'text'
      cid.className = 'mono'
      cid.value = oaDef.clientId
      cid.placeholder = '{{OAUTH_CLIENT_ID}}'
      cid.setAttribute('aria-label', 'Default OAuth2 client ID')
      cid.disabled = locked
      const csec = createPasswordInput({
        value: oaDef.clientSecret,
        placeholder: '{{OAUTH_CLIENT_SECRET}}',
        ariaLabel: 'Default OAuth2 client secret',
        disabled: locked,
        onInput: (val) => {
          oaDef = { ...oaDef, clientSecret: val }
          emitDef(oaDef)
        }
      })
      url.addEventListener('input', () => {
        oaDef = { ...oaDef, tokenUrl: url.value }
        emitDef(oaDef)
      })
      cid.addEventListener('input', () => {
        oaDef = { ...oaDef, clientId: cid.value }
        emitDef(oaDef)
      })
      fieldsHost.append(url, cid, csec.root)
    }

    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.style.fontSize = '0.75rem'
    hint.textContent = 'Saved as # @auth-default at top of file.'
    bodyBox.append(fieldsHost, hint)
  }

  bar.append(bodyBox)
  return bar
}
