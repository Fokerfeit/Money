import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, TextInput, Alert, StyleSheet, ScrollView,
  TouchableOpacity, Pressable, Share, Image, AppState,
  Dimensions, Modal, Animated, Platform, KeyboardAvoidingView, RefreshControl, Keyboard,
} from 'react-native';
// Real safe-area insets on Android too (tester batch, item 8). react-native's own
// SafeAreaView only pads on iOS; with edgeToEdgeEnabled the app draws under the
// Android navigation bar, so bottom buttons sat on top of the system buttons.
// This drop-in SafeAreaView pads every screen by the actual system-bar insets.
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import nacl from 'tweetnacl';
// BIP39 (audited, RN-safe, bundles its own wordlist). We use the ENTROPY path
// (entropyToMnemonic / mnemonicToEntropy) — NOT the PBKDF2 mnemonic→seed path —
// so the 24 words encode the wallet's existing 32-byte seed directly and restore
// the EXACT same address. Proven 30001/30001 round-trips.
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist as bip39Words } from '@scure/bip39/wordlists/english.js';
import * as ExpoCrypto from 'expo-crypto';
import * as LocalAuthentication from 'expo-local-authentication';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { Audio } from 'expo-av';   // sound only — the intro VIDEO now uses expo-video (tester batch, item 3)
import { useVideoPlayer, VideoView } from 'expo-video';
import * as Application from 'expo-application';
import Constants from 'expo-constants';

// ── Which build is running (shown small in the header + main-screen footer) ──
// Version + build number come from the INSTALLED binary (Android versionName /
// versionCode), never hardcoded — so a tester's screenshot always says exactly
// which APK they have. The git commit is baked into the app config at build time
// (extra.gitCommit, from EAS_BUILD_GIT_COMMIT_HASH); anything missing reads "dev".
const APP_VERSION = Application.nativeApplicationVersion || 'dev';
const APP_BUILD   = Application.nativeBuildVersion || 'dev';
const GIT_COMMIT  = String((Constants.expoConfig && Constants.expoConfig.extra && Constants.expoConfig.extra.gitCommit) || 'dev').slice(0, 7);

// "Use phone PIN / pattern instead" — native, credential-only (modules/device-credential).
import { confirmDeviceCredential, isDeviceCredentialAvailable } from './modules/device-credential';
// Optional app passcode — a GATE only (passcode.js: scrypt + salt + lockout, recovery = 24 words).
import { createPasscodeStore } from './passcode';

// ── Ledger time (Oct 2026 device test, item 5) ──────────────────────────────
// tx.time is a time-only string written by the SERVER in ITS time zone (UTC), so a
// 6:40 PM Toronto send read "10:40:29 PM". Show tx.timestamp instead, in the PHONE's
// time zone and language, with the date: "7 Oct 2026 · 6:40 p.m." / "Oct 7, 2026 ·
// 6:40 PM" / "7 oct. 2026 · 18 h 40". `locale`/`timeZone` default to the phone's own —
// they exist only so a test can pin them. Falls back to tx.time if there is no usable
// timestamp (old entries) or the engine can't format dates.
const formatTxTime = (tx, locale, timeZone) => {
  const ts = tx ? Number(tx.timestamp) : NaN;
  if (!Number.isFinite(ts) || ts <= 0) return (tx && tx.time) || '';
  try {
    const d = new Date(ts);
    const zone = timeZone ? { timeZone } : {};
    const date = d.toLocaleDateString(locale, { ...zone, day: 'numeric', month: 'short', year: 'numeric' });
    const time = d.toLocaleTimeString(locale, { ...zone, hour: 'numeric', minute: '2-digit' });
    return `${date} · ${time}`;
  } catch {
    return (tx && tx.time) || '';
  }
};

// ── Restore "return-to" (item 3): the Restore screen's Back returns to whichever
// screen opened it; with no opener it falls back to the wallet (ignited) or the Oath.
const restoreBackTarget = (openedFrom, isIgnited) =>
  (openedFrom === null || openedFrom === undefined) ? (isIgnited ? 0 : 12) : openedFrom;

// The app passcode store, on the phone's hardware-backed SecureStore.
const passcodeStore = createPasscodeStore({
  storage: SecureStore,
  randomBytes: (n) => ExpoCrypto.getRandomBytes(n),
});
const fmtWait = (ms) => (ms >= 60_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.ceil(ms / 1000)} s`);
// Sovereignty model: identity is the user's on-device ed25519 keypair.
// No third-party identity provider (no Google, no Firebase phone auth) — those
// are centralized choke points that can be banned or pressured, which would
// contradict the mission. Sybil resistance is handled separately (invite codes
// → social vouching → validator-eligibility → faucet decay), NOT by the login.
// ── Pure-JS TOTP — no native modules, RFC 6238 compliant ──────────────────
// SHA-1 (RFC 3174)
const _sha1 = (m) => {
  const H=[0x67452301,0xEFCDAB89,0x98BADCFE,0x10325476,0xC3D2E1F0];
  const K=[0x5A827999,0x6ED9EBA1,0x8F1BBCDC,0xCA62C1D6];
  const bits=m.length*8; const p=[...m,0x80];
  while(p.length%64!==56)p.push(0);
  for(let i=7;i>=0;i--)p.push((bits/Math.pow(2,i*8))&0xFF);
  for(let i=0;i<p.length;i+=64){
    const W=[];
    for(let j=0;j<16;j++)W[j]=(p[i+j*4]<<24)|(p[i+j*4+1]<<16)|(p[i+j*4+2]<<8)|p[i+j*4+3];
    for(let j=16;j<80;j++){const x=W[j-3]^W[j-8]^W[j-14]^W[j-16];W[j]=(x<<1)|(x>>>31);}
    let [a,b,c,d,e]=H;
    for(let j=0;j<80;j++){
      const t=Math.floor(j/20); let f,k;
      if(t===0){f=(b&c)|(~b&d);k=K[0];}else if(t===1){f=b^c^d;k=K[1];}
      else if(t===2){f=(b&c)|(b&d)|(c&d);k=K[2];}else{f=b^c^d;k=K[3];}
      const tmp=(((a<<5)|(a>>>27))+f+e+k+W[j])>>>0;
      e=d;d=c;c=((b<<30)|(b>>>2))>>>0;b=a;a=tmp;
    }
    H[0]=(H[0]+a)>>>0;H[1]=(H[1]+b)>>>0;H[2]=(H[2]+c)>>>0;H[3]=(H[3]+d)>>>0;H[4]=(H[4]+e)>>>0;
  }
  return H.reduce((r,h)=>[...r,(h>>>24)&0xFF,(h>>>16)&0xFF,(h>>>8)&0xFF,h&0xFF],[]);
};
const _hmac1 = (key,msg) => {
  const BL=64; let k=key.length>BL?_sha1(key):[...key];
  while(k.length<BL)k.push(0);
  return _sha1([...k.map(b=>b^0x5C),..._sha1([...k.map(b=>b^0x36),...msg])]);
};
const _B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const _b32dec = (s) => {
  s=s.toUpperCase().replace(/=+$/,'').replace(/[^A-Z2-7]/g,'');
  let bits=''; for(const c of s)bits+=_B32.indexOf(c).toString(2).padStart(5,'0');
  const out=[]; for(let i=0;i+8<=bits.length;i+=8)out.push(parseInt(bits.slice(i,i+8),2));
  return out;
};
const _b32enc = (bytes) => {
  let bits=''; for(const b of bytes)bits+=b.toString(2).padStart(8,'0');
  let r=''; for(let i=0;i+5<=bits.length;i+=5)r+=_B32[parseInt(bits.slice(i,i+5),2)];
  return r;
};
const _totpAt = (secret,T) => {
  const h=_hmac1(_b32dec(secret),[0,0,0,0,(T>>>24)&0xFF,(T>>>16)&0xFF,(T>>>8)&0xFF,T&0xFF]);
  const o=h[19]&0x0F; const code=((h[o]&0x7F)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3];
  return String(code%1_000_000).padStart(6,'0');
};
// Public API — drop-in replacement for otplib's authenticator
const authenticator = {
  generateSecret: () => _b32enc([...ExpoCrypto.getRandomBytes(20)]),
  generate:  (secret) => _totpAt(secret, Math.floor(Date.now()/1000/30)),
  check: (token, secret) => [-1,0,1].some(d => _totpAt(secret, Math.floor(Date.now()/1000/30)+d) === String(token).padStart(6,'0')),
};
import { BACKEND_URL, MAINNET_URL, TESTNET_URL, BASE_PENALTY, DISCONNECT_GRACE_MS, RESERVE_ADDRESS, getNetwork, isTestnet, setNetwork, loadNetwork } from './config';
import { createContactStore, normAddress, isValidAddress } from './contacts';
import MoneySymbol from './MoneySymbol';
import {
  SealMedallion, GoldCoin, IgnitedCoin, ForgeHammerSVG, AnvilSVG, ForgeSparks,
  FlameIcon, LockIcon, CheckSeal, HourglassIcon, PendingCircle, CameraIrisIcon,
  EyeIcon, ThumbprintIcon, IgnitionBurst,
  IconPerson, IconCalendar, IconGlobe, IconAt, IconProfession, IconPhone, IconLink,
  FaceFront, FaceSide, GoldDivider,
  ClayWhatIsThis, ClayWhoMadeThis, ClayIsItSafe, ClayBuildItBetter, ClayWhyTrust,
} from './Icons';
import QRCode from 'react-native-qrcode-svg';
import * as Clipboard from 'expo-clipboard';
import { nodeIndicator } from './phone_node';
import * as humanCheck from './human_check';
import { routeOf, tabBarModel, restoreBackLabel } from './tab_nav';
import { friendlyServerError } from './friendly_errors';
import {
  useHoloBackground, useHoloTransition, HoloBackground, DepthFrame, useTilt,
  glassCard, glassButton, glassOnboardCard, glassTermBox,
} from './HoloFX';

const { width } = Dimensions.get('window');

// ── Copy the seal address (tester feedback Oct 8, item A) ───────────────────
// Only a well-formed public seal address (M_ + hex) is ever put on the clipboard.
const copySealAddress = async (address, clipboard) => {
  if (typeof address !== 'string' || !/^M_[0-9A-F]{16,64}$/i.test(address)) return false;
  try { await clipboard.setStringAsync(address); return true; } catch { return false; }
};

// ── The phone's own node (tester feedback Oct 8, item C) ────────────────────
// No node runs inside the app yet, so this is null and PHONE NODE shows OFF. The
// swarm bridge will put its live node here (an object with stats()); nothing else
// may. There is no setting, flag or state that can change it.
const PHONE_NODE = null;

// ── Platform guard ──────────────────────────────────────────────────────────
// On web, biometrics and native camera don't exist.
// IS_WEB lets us skip those gates cleanly so the preview stays navigable.
const IS_WEB = typeof document !== 'undefined';
// useNativeDriver must be false on web — no native animation module in browser
const NATIVE_DRIVER = !IS_WEB;

// ── Crypto ─────────────────────────────────────────────────────────────────
const toHex   = (arr) => Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/.{2}/g).map(b => parseInt(b, 16)));

const createKeypair = () => {
  const seed = ExpoCrypto.getRandomBytes(32);
  const kp   = nacl.sign.keyPair.fromSeed(seed);
  return {
    address:   'M_' + toHex(kp.publicKey).substring(0, 32).toUpperCase(),
    publicKey: toHex(kp.publicKey),
    secretKey: toHex(kp.secretKey),
  };
};

const signTx = (from, to, amount, timestamp, secretKeyHex) => {
  const msg      = `${from}:${to}:${amount}:${timestamp}`;
  const msgBytes = Uint8Array.from(Array.from(msg).map(c => c.charCodeAt(0)));
  return toHex(nacl.sign.detached(msgBytes, fromHex(secretKeyHex)));
};

// ── Faucet reward formula ───────────────────────────────────────────────────
const calcReward = (count) => {
  const tiers = Math.floor(count / 1_000_000);
  let r = 1_000_000;
  for (let i = 0; i < tiers; i++) r *= 0.8;
  return Math.max(Math.floor(r), 1);
};

const fmt = (n) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const todayStr = () => new Date().toISOString().split('T')[0];

// ── Currency symbol — used like $ or ₿ ────────────────────────────────────
const Ɱ = 'Ɱ';
const fmtM = (n) => `${Ɱ} ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Liveness voice matching — multilingual ──────────────────────────────────
const NUMBER_WORDS = {
  1: ['one','1','won',                        // English
      'un','une',                              // French
      'uno',                                   // Spanish / Italian / Portuguese
      'eins','ein',                            // German
      'один','odyn',                           // Russian / Ukrainian
      'bir',                                   // Turkish / Azerbaijani
      'yek','yak',                             // Farsi / Dari
      'ichi', 'yi ',                           // Japanese / Chinese
      'wahid','واحد',                          // Arabic
      'ek','एक',                               // Hindi
      'moja','moja ',                          // Swahili
      'en ','ett',                             // Swedish / Norwegian
  ],
  2: ['two','2','too','to ',                  // English
      'deux',                                  // French
      'dos',                                   // Spanish / Portuguese
      'due',                                   // Italian
      'zwei',                                  // German
      'два','dva',                             // Russian / Ukrainian
      'iki',                                   // Turkish
      'do ',                                   // Farsi / Hindi
      'ni ','er ',                             // Japanese / Chinese
      'ithnan','اثنان',                        // Arabic
      'mbili',                                 // Swahili
      'två','to ',                             // Swedish / Norwegian
  ],
  3: ['three','3',                            // English
      'trois',                                 // French
      'tres',                                  // Spanish / Portuguese
      'tre',                                   // Italian / Swedish / Norwegian
      'drei',                                  // German
      'три','try',                             // Russian / Ukrainian
      'üç','uch',                              // Turkish
      'seh','se ',                             // Farsi
      'san ','sān',                            // Japanese / Chinese
      'thalatha','ثلاثة',                      // Arabic
      'teen','तीन',                            // Hindi
      'tatu',                                  // Swahili
  ],
  4: ['four','4','for','fore',               // English
      'quatre',                                // French
      'cuatro',                                // Spanish
      'quatro',                                // Portuguese
      'quattro',                               // Italian
      'vier',                                  // German / Dutch
      'четыре','chotyry',                      // Russian / Ukrainian
      'dört','dort',                           // Turkish
      'chahar',                                // Farsi
      'shi ','sì ',                            // Japanese / Chinese
      'arba','أربعة',                          // Arabic
      'char','चार',                            // Hindi
      'nne','ine',                             // Swahili
      'fyra','fire',                           // Swedish / Norwegian
  ],
  5: ['five','5',                             // English
      'cinq',                                  // French
      'cinco',                                 // Spanish / Portuguese
      'cinque',                                // Italian
      'fünf','funf',                           // German
      'пять','pyat',                           // Russian
      'beş','bes',                             // Turkish
      'panj',                                  // Farsi
      'go ','wǔ ',                             // Japanese / Chinese
      'khamsa','خمسة',                         // Arabic
      'paanch','पाँच',                         // Hindi
      'tano',                                  // Swahili
      'fem',                                   // Swedish / Norwegian / Danish
  ],
};
const matchesNumber = (transcript, target) =>
  (NUMBER_WORDS[target] || []).some(w => transcript.toLowerCase().includes(w.toLowerCase()));

// ── Seal-mark validation ──────────────────────────────────────────────────
// ── WobbleTile — jiggles ONLY when touched (or hovered on web) ───────────────
// `delay` kept for call-site compatibility; no longer used (was a looping idle
// wobble, which read as distracting — now it reacts to interaction instead).
function WobbleTile({ children, delay = 0, amplitude = 2.4 }) {
  const wobble = useRef(new Animated.Value(0)).current;
  const jiggle = () => {
    wobble.stopAnimation();
    wobble.setValue(0);
    // quick tip, then a springy settle that overshoots back-and-forth = wobble
    Animated.sequence([
      Animated.timing(wobble, { toValue: 1, duration: 80, useNativeDriver: NATIVE_DRIVER }),
      Animated.spring(wobble, { toValue: 0, friction: 3, tension: 90, useNativeDriver: NATIVE_DRIVER }),
    ]).start();
  };
  const rotate = wobble.interpolate({ inputRange: [-1, 1], outputRange: [`-${amplitude}deg`, `${amplitude}deg`] });
  return (
    <Pressable onPressIn={jiggle} onHoverIn={jiggle}>
      <Animated.View style={{ transform: [{ rotate }] }}>
        {children}
      </Animated.View>
    </Pressable>
  );
}

// A real seal mark is 'M_' + 32 uppercase hex chars (see createKeypair).
// We accept a small length range to stay tolerant of any future format tweaks,
// but reject anything that clearly isn't an address so funds can't be sent into
// the void by a typo.
const isValidSealMark = (addr) => {
  const a = (addr || '').trim();
  return /^M_[0-9A-F]{16,64}$/i.test(a);
};

// ── Display helpers ─────────────────────────────────────────────────────────
// Contacts are stored upper-cased; ledger addresses arrive from the server as-is,
// so both sides are normalised before comparing.
const contactNameFor = (addr, contacts) => {
  if (!addr || !Array.isArray(contacts)) return null;
  const a = normAddress(addr);
  const hit = contacts.find((c) => c && normAddress(c.address) === a);
  return hit ? hit.nickname : null;
};

// `contacts` is optional: called with one argument this behaves exactly as before.
const displayAddr = (addr, contacts) =>
  addr === 'FAUCET'         ? 'COMMON TREASURY' :
  addr === RESERVE_ADDRESS  ? 'COMMON RESERVE'  :
  contactNameFor(addr, contacts) || addr;

// FAUCET and SWARM_RESERVE are book-keeping labels, not M_ seal marks, so
// isValidAddress already excludes them from being named.
const canNameAddr = (addr, selfAddr) =>
  isValidAddress(addr) && normAddress(addr) !== normAddress(selfAddr);

// Address book — persisted via AsyncStorage (same mechanism as keypair_v3/biokey_v1).
const contactStore = createContactStore(AsyncStorage);

// ── Face capture steps ──────────────────────────────────────────────────────
// icon: 'front' | 'left' | 'right' — rendered as SVG face icon in the scan UI
//
// Pose gating — yawAngle convention (expo-face-detector, front/selfie camera):
//   ~0        = facing straight
//   positive  = face rotated to user's LEFT  (mirrored front cam)
//   negative  = face rotated to user's RIGHT
// minYaw / maxYaw define the accepted range; -999 / 999 = unbounded on that side.
// requiresTap: true  → user must tap when they've achieved the pose (no auto-countdown)
// requiresTap: false → auto-countdown captures after 3s
const FACE_STEPS = [
  { instruction: 'Face straight — fill the oval', icon: 'front', requiresTap: false },
  { instruction: 'Turn your head to one side',    icon: 'left',  requiresTap: true  },
  { instruction: 'Return to center and hold',     icon: 'front', requiresTap: false },
];

// (Daily missions removed with the suns mechanic.)

const RE_AUTH_COUNTDOWN = 3;

// How long the app must be in the background before re-opening forces a full
// re-auth (biometric + MONEY PIN). Short app-switches stay unlocked.
const REAUTH_AWAY_MS = 5 * 60 * 1000; // 5 minutes

// (Identity/KYC contribution cards removed with the suns mechanic.)

// ── Screen entry animation — every screen fades + scales in from slightly zoomed-out ─
const ScreenWrapper = ({ children, style, domainBar = true }) => {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, tension: 55, friction: 9, useNativeDriver: NATIVE_DRIVER }).start();
  }, []);
  const scaleInterp = anim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] });
  return (
    <Animated.View style={[{ flex: 1, backgroundColor: 'transparent' }, style, { opacity: anim, transform: [{ scale: scaleInterp }] }]}>
      {/* The deep-space background + depth frame are rendered ONCE at the app
          root (see App() at the bottom) so EVERY screen shows them — not just
          the ones wrapped in ScreenWrapper. */}
      {children}
      {/* Domain bar — floats above all screens on native (web is handled by HoloFX CSS).
          The wallet screen draws its own pinned glass DomainStrip instead. */}
      {Platform.OS !== 'web' && domainBar && (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0 }} pointerEvents="none">
          <SafeAreaView edges={['top']} style={{ backgroundColor: 'transparent' }}>
            <Text style={{
              textAlign: 'center',
              color: 'rgba(212,175,55,0.55)',
              fontSize: 10,
              letterSpacing: 3.5,
              fontWeight: '600',
              paddingVertical: 5,
              textShadowColor: 'rgba(212,175,55,0.35)',
              textShadowOffset: { width: 0, height: 0 },
              textShadowRadius: 8,
            }}>
              moneyforeveryone.app
            </Text>
          </SafeAreaView>
        </View>
      )}
    </Animated.View>
  );
};

// ── DomainStrip — the pinned "moneyforeveryone.app" bar on the wallet screen ──
// (tester feedback Oct 8, B1). It sits in the layout ABOVE the scroll view, so it
// stays put while the wallet scrolls, and its own glass backing means scrolled
// content never shows through its text.
const DomainStrip = () => (
  <View style={s.domainStrip} pointerEvents="none">
    <Text style={s.domainStripText}>moneyforeveryone.app</Text>
  </View>
);

// ── HumanCheckCard — "🛂 Prove you're human" (About screen) ──────────────────
// Renders humanCheckView() (human_check.js). It only READS status and routes the
// buttons: Verify → the Self app (onVerify), beta code → the existing invite-code
// field (onBetaCode). No mint logic here.
const HumanCheckCard = ({ view, busy, onVerify, onBetaCode, onRecheck }) => {
  const T = humanCheck.TEXT;
  const [privacyOpen, setPrivacyOpen] = useState(false);   // closed by default; same text when opened
  const at = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return (
    <View style={[s.onboardCard, glassOnboardCard, s.hcCard]}>
      <Text style={s.hcTitle}>{T.title}</Text>
      <Text style={s.hcBody}>{T.intro}</Text>

      <View style={s.hcRows}>
        {view.rows.map((r) => (
          <View key={r.net} style={[s.hcRow, r.active && s.hcRowActive]}>
            <Text style={s.hcNet}>{r.label}</Text>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={[s.hcState, r.state === 'yes' ? s.hcYes : s.hcWait]}>{busy && !r.cachedAt && r.state === 'unknown' ? '⏳ Checking…' : r.line}</Text>
              {r.cachedAt ? <Text style={s.hcCached}>saved {at(r.cachedAt)} · couldn't refresh</Text> : null}
            </View>
          </View>
        ))}
      </View>

      {view.joined ? (
        <Text style={s.hcJoined}>{view.joinedLine}</Text>
      ) : (
        <>
          <TouchableOpacity
            disabled={!view.verify.enabled}
            onPress={onVerify}
            activeOpacity={0.8}
            style={[s.hcBtn, view.verify.enabled ? s.hcBtnOn : s.hcBtnOff]}>
            <Text style={[s.hcBtnText, { color: view.verify.enabled ? '#1A0A00' : '#7A5C3A' }]}>{view.verify.label}</Text>
            {view.verify.sub ? <Text style={s.hcBtnSub}>{view.verify.sub}</Text> : null}
          </TouchableOpacity>
          {view.mock ? <Text style={s.hcMock}>{T.mock}</Text> : null}
          <TouchableOpacity onPress={onBetaCode} activeOpacity={0.8} style={[s.hcBtn, s.hcBtnBeta]}>
            <Text style={s.hcBtnText}>{view.beta.label}</Text>
            <Text style={s.hcBtnSub}>{view.beta.sub}</Text>
          </TouchableOpacity>
        </>
      )}

      <View style={s.hcPrivacy}>
        <TouchableOpacity
          onPress={() => setPrivacyOpen((o) => !o)}
          accessibilityRole="button"
          accessibilityState={{ expanded: privacyOpen }}
          activeOpacity={0.8}
          style={s.hcPrivacyHead}>
          <Text style={s.hcPrivacyTitle}>{T.privacyTitle}</Text>
          <Text style={s.hcPrivacyChevron}>{privacyOpen ? '▲' : '▼'}</Text>
        </TouchableOpacity>
        {privacyOpen ? <Text style={s.hcPrivacyText}>{T.privacy}</Text> : null}
      </View>

      <TouchableOpacity onPress={onRecheck} disabled={busy} style={{ alignSelf: 'center', marginTop: 10, padding: 6 }}>
        <Text style={{ color: busy ? '#5A3D1A' : '#D4AF37', fontSize: 12, letterSpacing: 0.5 }}>{busy ? 'Checking…' : T.recheck}</Text>
      </TouchableOpacity>
    </View>
  );
};

// ── PhoneNodeStatus — "⛏️ PHONE NODE" (tester feedback Oct 8, item C) ────────
// What it shows comes ONLY from nodeIndicator() (phone_node.js) applied to the
// live stats of a node running inside the app. Today `node` is null → OFF (dim,
// no motion). ON (green, pulsing) needs a real node reporting running + relay
// connected + ≥1 fresh peer + a trade it checked itself in the last 2 minutes.
const PhoneNodeStatus = ({ node }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!node) return undefined;                 // nothing to watch → no timer
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [node]);
  let stats = null;
  try { stats = node && typeof node.stats === 'function' ? node.stats() : null; } catch { stats = null; }
  const view = nodeIndicator(stats, now);
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (view.on !== true) { pulse.setValue(0); return undefined; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 900, useNativeDriver: NATIVE_DRIVER }),
      Animated.timing(pulse, { toValue: 0, duration: 900, useNativeDriver: NATIVE_DRIVER }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [view.on]);
  if (view.on !== true) {
    return (
      <View style={[s.nodeRow, s.nodeRowOff]}>
        <Text style={[s.nodeIcon, { opacity: 0.45 }]}>⛏️</Text>
        <View style={{ flex: 1 }}>
          <Text style={[s.nodeTitle, { color: '#7A6548' }]}>PHONE NODE · OFF</Text>
          <Text style={[s.nodeSub, { color: '#6B5A43' }]}>Your phone isn't validating yet — coming with the swarm bridge.</Text>
        </View>
      </View>
    );
  }
  const dotOpacity = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.45, 1] });
  return (
    <View style={[s.nodeRow, s.nodeRowOn]}>
      <Animated.View style={[s.nodeDot, { opacity: dotOpacity }]} />
      <View style={{ flex: 1 }}>
        <Text style={[s.nodeTitle, { color: '#9BE098' }]}>⛏️ PHONE NODE · ON</Text>
        <Text style={[s.nodeSub, { color: '#C9E8C6' }]}>Validating trades with {view.peers} {view.peers === 1 ? 'peer' : 'peers'} · flat share, no extra reward</Text>
      </View>
    </View>
  );
};

// ── KeyboardSafe — THE one shared wrapper for every screen with a text input ──
// (tester batch, items 6 + 8). With Android edge-to-edge the window no longer
// shrinks for the keyboard, so inputs low on the screen were hidden behind it.
// KeyboardAvoidingView lifts the content by the keyboard's height; the ScrollView
// lets the focused field be scrolled into view (taps on buttons still work while
// the keyboard is up). Bottom insets come from the safe-area SafeAreaView that
// wraps each screen. `scroll={false}` is for modals that lay out their own content.
const KeyboardSafe = ({ children, scroll = true, contentContainerStyle, refreshControl }) => (
  <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
    {scroll ? (
      <ScrollView
        contentContainerStyle={contentContainerStyle}
        keyboardShouldPersistTaps="handled"
        refreshControl={refreshControl}>
        {children}
      </ScrollView>
    ) : children}
  </KeyboardAvoidingView>
);

// ── BuildTag — which build is running, on EVERY screen (Oct device test, item 4) ──
// Drawn once at the app root (every screen) and inside each Modal (modals open in
// their own window). Tiny, grey, top-right on the domain-bar row, below the status
// bar; it ignores touches so it can never block a button.
const BuildTag = () => {
  const insets = useSafeAreaInsets();
  return (
    <View pointerEvents="none" style={{ position: 'absolute', top: insets.top + 6, right: 10, zIndex: 999 }}>
      <Text style={{ color: 'rgba(160,135,100,0.6)', fontSize: 9, letterSpacing: 0.5 }}>v{APP_VERSION} ({APP_BUILD})</Text>
    </View>
  );
};

// ── Bottom tab bar (human-check job) ────────────────────────────────────────
// useKeyboardOpen: the bar steps aside while the keyboard is up.
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const a = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', () => setOpen(true));
    const b = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setOpen(false));
    return () => { a.remove(); b.remove(); };
  }, []);
  return open;
}

// TabBar draws tabBarModel() (tab_nav.js) — nothing else. A tab press only calls
// onSelect(key): no lock, passcode, signing or send logic is reachable from here.
// It sits INSIDE the screen's safe-area view, so it rides above the Android
// navigation buttons.
const TabBar = ({ model, onSelect }) => {
  if (!model.visible) return null;
  return (
    <View style={s.tabBar} accessibilityRole="tablist">
      {model.tabs.map((t) => (
        <TouchableOpacity
          key={t.key}
          accessibilityRole="tab"
          accessibilityLabel={t.label}
          accessibilityState={{ selected: t.active }}
          onPress={() => onSelect(t.key)}
          activeOpacity={0.75}
          style={[s.tabItem, t.active && s.tabItemActive]}>
          <Text style={[s.tabIcon, !t.active && { opacity: 0.55 }]}>{t.icon}</Text>
          <Text style={[s.tabLabel, t.active && s.tabLabelActive]}>{t.label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
};

// ── TermBox — an Oath tick-box ──────────────────────────────────────────────
// Ticked = gold fill + gold border + bold dark tick + a soft gold glow made of two
// stacked translucent rings (Android-safe: no shadow/elevation needed).
// Unticked = a dim outline with NO fill, so the two states are obvious at a glance.
const TermBox = ({ checked }) => (
  <View style={s.termBoxWrap}>
    {checked ? <View pointerEvents="none" style={s.termGlowOuter} /> : null}
    {checked ? <View pointerEvents="none" style={s.termGlowInner} /> : null}
    <View nativeID={checked ? 'term-checked' : 'term-unchecked'} style={[s.termBox, checked ? s.termBoxChecked : s.termBoxOff]}>
      {checked ? <Text style={s.termCheck}>✓</Text> : null}
    </View>
  </View>
);

// A clear way out of Back up (50) / Restore (51), where the tab bar is hidden.
const BackButton = ({ label, onPress }) => (
  <TouchableOpacity onPress={onPress} accessibilityRole="button" activeOpacity={0.75} style={s.backBtn}>
    <Text style={s.backBtnText}>← {label}</Text>
  </TouchableOpacity>
);

// ── NavRow — the way out of an onboarding screen (Oct device test, item 3) ───
const NavRow = ({ onBack, onRestore }) => (
  <View style={{ alignItems: 'center', marginTop: 18, gap: 10 }}>
    {onRestore ? (
      <TouchableOpacity onPress={onRestore} style={{ paddingVertical: 6 }}>
        <Text style={{ color: '#9A7B4A', fontSize: 13, letterSpacing: 0.5, textAlign: 'center' }}>♻️ Restore an existing wallet (24 words)</Text>
      </TouchableOpacity>
    ) : null}
    {onBack ? (
      <TouchableOpacity onPress={onBack} style={{ paddingVertical: 6 }}>
        <Text style={{ color: '#7A5C3A', fontSize: 13, letterSpacing: 1 }}>← Back</Text>
      </TouchableOpacity>
    ) : null}
  </View>
);

// ── Ambient floating glow orbs — purely decorative depth layer ───────────
const GlowOrbs = () => {
  const o1 = useRef(new Animated.Value(0)).current;
  const o2 = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const a1 = Animated.loop(Animated.sequence([
      Animated.timing(o1, { toValue: 1, duration: 5500, useNativeDriver: NATIVE_DRIVER }),
      Animated.timing(o1, { toValue: 0, duration: 5500, useNativeDriver: NATIVE_DRIVER }),
    ]));
    const a2 = Animated.loop(Animated.sequence([
      Animated.timing(o2, { toValue: 0, duration: 3200, useNativeDriver: NATIVE_DRIVER }),
      Animated.timing(o2, { toValue: 1, duration: 7000, useNativeDriver: NATIVE_DRIVER }),
      Animated.timing(o2, { toValue: 0, duration: 5000, useNativeDriver: NATIVE_DRIVER }),
    ]));
    a1.start(); a2.start();
    return () => { a1.stop(); a2.stop(); };
  }, []);
  const y1  = o1.interpolate({ inputRange: [0, 1], outputRange: [0, 35] });
  const y2  = o2.interpolate({ inputRange: [0, 1], outputRange: [0, -28] });
  const op1 = o1.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.05, 0.13, 0.05] });
  const op2 = o2.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.03, 0.10, 0.03] });
  return (
    <View nativeID="native-glow-orbs" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }} pointerEvents="none">
      <Animated.View style={{
        position: 'absolute', top: '8%', left: '-30%',
        width: width * 0.9, height: width * 0.9, borderRadius: width * 0.45,
        backgroundColor: '#D4AF37', opacity: op1, transform: [{ translateY: y1 }],
      }} />
      <Animated.View style={{
        position: 'absolute', bottom: '12%', right: '-25%',
        width: width * 0.75, height: width * 0.75, borderRadius: width * 0.375,
        backgroundColor: '#8B3A00', opacity: op2, transform: [{ translateY: y2 }],
      }} />
    </View>
  );
};

// ── Expanding pulse ring — centred on the element it surrounds ────────────
const PulseRing = ({ size, color = '#D4AF37', delay = 0 }) => {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.delay(delay),
        Animated.timing(anim, { toValue: 1, duration: 1800, useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(anim, { toValue: 0, duration: 0,    useNativeDriver: NATIVE_DRIVER }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, []);
  const sc = anim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.55] });
  const op = anim.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.55, 0.20, 0] });
  return (
    <Animated.View pointerEvents="none" style={{
      position: 'absolute',
      width: size, height: size, borderRadius: size / 2,
      borderWidth: 1.5, borderColor: color,
      opacity: op, transform: [{ scale: sc }],
    }} />
  );
};

// ── App ────────────────────────────────────────────────────────────────────
// ── Animated press button — pops OUT on touch (3D lift feel) ─────────────
const AnimatedPress = ({ onPress, style, children, disabled, glowRadius = 16 }) => {
  const scale  = useRef(new Animated.Value(1)).current;
  const transY = useRef(new Animated.Value(0)).current;
  const glow   = useRef(new Animated.Value(0)).current;   // 0 → 1 light-up

  const pressIn = () => Animated.parallel([
    Animated.spring(scale,  { toValue: 1.05, speed: 200, bounciness: 0, useNativeDriver: NATIVE_DRIVER }),
    Animated.spring(transY, { toValue: -5,   speed: 200, bounciness: 0, useNativeDriver: NATIVE_DRIVER }),
    Animated.timing(glow,   { toValue: 1, duration: 90, useNativeDriver: NATIVE_DRIVER }),
  ]).start();

  const pressOut = () => Animated.parallel([
    Animated.spring(scale,  { toValue: 1.0, speed: 18, bounciness: 16, useNativeDriver: NATIVE_DRIVER }),
    Animated.spring(transY, { toValue: 0,   speed: 18, bounciness: 16, useNativeDriver: NATIVE_DRIVER }),
    Animated.timing(glow,   { toValue: 0, duration: 280, useNativeDriver: NATIVE_DRIVER }),
  ]).start();

  return (
    <TouchableOpacity onPress={onPress} onPressIn={pressIn} onPressOut={pressOut} activeOpacity={1} disabled={disabled}>
      <Animated.View style={[style, { transform: [{ scale }, { translateY: transY }] }]}>
        {children}
        {/* light-up sheen — brightens the button on press */}
        <Animated.View pointerEvents="none" style={{
          position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: glowRadius,
          backgroundColor: '#FFF1C4',
          opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [0, 0.30] }),
        }} />
      </Animated.View>
    </TouchableOpacity>
  );
};

// ── MoneyAmount — logo symbol + formatted number side by side ────────────
// Use this anywhere you want the real M+handshake mark instead of Ɱ.
// Inside <Text> nodes you must still use the Ɱ character (React Native
// cannot embed a View/SVG inside a Text).
const MoneyAmount = ({ value, size = 14, color = '#7DB87A', textStyle }) => (
  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
    <MoneySymbol size={size} color={color} style={{ marginRight: 4 }} />
    <Text style={textStyle}>
      {Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
    </Text>
  </View>
);

// ── PIN Box Row — 6 individual digit boxes backed by a hidden TextInput ────
// Tapping anywhere on the row focuses the invisible input.
// Masking with ● so the PIN is never visible on screen.
const PinBoxRow = ({ value, onChange, inputRef }) => (
  <TouchableOpacity activeOpacity={1} onPress={() => inputRef?.current?.focus()} style={{ alignItems: 'center' }}>
    <View style={{ flexDirection: 'row', gap: 10, marginVertical: 8 }}>
      {Array.from({ length: 6 }, (_, i) => (
        <View key={i} style={[
          pinBoxStyle.box,
          value.length === i && pinBoxStyle.boxActive,
          value.length > i  && pinBoxStyle.boxFilled,
        ]}>
          <Text style={pinBoxStyle.dot}>{value[i] ? '●' : ''}</Text>
        </View>
      ))}
    </View>
    <TextInput
      ref={inputRef}
      style={{ position: 'absolute', opacity: 0, width: 1, height: 1 }}
      keyboardType="number-pad"
      maxLength={6}
      value={value}
      onChangeText={onChange}
      caretHidden
    />
  </TouchableOpacity>
);
const pinBoxStyle = StyleSheet.create({
  box:      { width: 44, height: 54, borderRadius: 10, backgroundColor: 'rgba(30,14,4,0.9)', borderWidth: 1.5, borderColor: '#3A2010', alignItems: 'center', justifyContent: 'center' },
  boxActive:{ borderColor: '#D4AF37', shadowColor: '#D4AF37', shadowOpacity: 0.6, shadowRadius: 8, elevation: 6 },
  boxFilled:{ borderColor: 'rgba(212,175,55,0.6)' },
  dot:      { fontSize: 22, color: '#D4AF37', lineHeight: 26 },
});

function AppInner() {
  const [address,   setAddress]   = useState('');
  const [balance,   setBalance]   = useState(0);
  const [userCount, setUserCount] = useState(0);
  const [txs,       setTxs]       = useState([]);
  const [claimed,   setClaimed]   = useState(false);
  const [recipient, setRecipient] = useState('');
  // ── Address book (contacts) state ───────────────────────────────────────
  const [contacts,        setContacts]        = useState([]);
  const [contactsVisible, setContactsVisible] = useState(false);
  const [saveContactAddr, setSaveContactAddr] = useState(null);   // address pending save/rename (null = modal closed)
  const [editContactAddr, setEditContactAddr] = useState(null);   // address being renamed (null = new contact)
  const [contactNick,     setContactNick]     = useState('');
  const [addNick,         setAddNick]         = useState('');
  const [addAddr,         setAddAddr]         = useState('');
  const refreshContacts = async () => { try { setContacts(await contactStore.load()); } catch {} };
  useEffect(() => { refreshContacts(); }, []);
  const [amount,    setAmount]    = useState('');

  // Network toggle — mainnet ⇄ testnet, no rebuild required (config.js).
  const [network, setNetworkState] = useState(getNetwork());
  const [networkChosen, setNetworkChosen] = useState(false);   // has the user tapped a network on the ignition screen yet?
  const [switchingNet,  setSwitchingNet]  = useState(false);   // a network switch is mid-flight — freeze IGNITE + the picker

  // Wallet backup / restore (key recovery)
  const [seedInput,      setSeedInput]      = useState('');   // recovery key typed on Restore screen
  const [restorePreview, setRestorePreview] = useState(null); // { address, publicKey, secretKey } once a valid key is checked

  // ── Onboarding / screen state ─────────────────────────────────────────
  // null=loading | 12=oath | 3=leftThumb | 32=rightThumb
  // 35=PIN | 4=sealComplete (invite code + ignite) | 5=formation | 6=ignition
  // 99=reAuth | 0=mainApp
  const [onboardingStep,  setOnboardingStep]  = useState(null);
  const [showAboutScreen, setShowAboutScreen] = useState(false);
  const [mainTab, setMainTab] = useState('wallet');   // wallet | ledger | contacts | human | about
  // ── Intro video ───────────────────────────────────────────────────────
  const [showIntroVideo,  setShowIntroVideo]  = useState(true);   // plays on first launch only
  const [introFirstTime,  setIntroFirstTime]  = useState(true);  // false if seen before
  const [showSkipBtn,     setShowSkipBtn]     = useState(true);  // always visible
  const [bioKeyActive,   setBioKeyActive]   = useState(false);
  const [hasFingerprint, setHasFingerprint] = useState(false); // true only if fingerprint sensor AND enrolled
  // 'fingerprint' | 'face' | 'credential' — what actually unlocks this device right now
  const [authMethod,     setAuthMethod]     = useState('credential');

  // Terms checkboxes (step 1)
  const [termChecks, setTermChecks] = useState([false, false]);

  // Face scan
  const [faceStepIdx,      setFaceStepIdx]      = useState(0);
  const [faceCountdown,    setFaceCountdown]    = useState(3);
  const [photoRejectedMsg, setPhotoRejectedMsg] = useState(null);
  // Incrementing faceRetry / reAuthRetry forces the countdown useEffect to
  // restart the interval after a rejection — without this the timer is dead
  // because the interval clears itself before calling the capture function.
  const [faceRetry,        setFaceRetry]        = useState(0);
  const [reAuthRetry,      setReAuthRetry]      = useState(0);

  // (Formation/suns state removed.)

  // Liveness check (step 25)
  const [livenessNums,           setLivenessNums]           = useState([]);
  const [livenessIdx,            setLivenessIdx]            = useState(0);
  const [livenessStatus,         setLivenessStatus]         = useState('listening'); // 'listening' | 'correct'
  const [livenessTranscript,     setLivenessTranscript]     = useState('');          // live mic feedback
  const [livenessVoiceFails,     setLivenessVoiceFails]     = useState(0);           // misses before fallback
  const [livenessShowTapFallback,setLivenessShowTapFallback]= useState(false);       // show tap-number button

  // Re-auth (step 99)
  const [reAuthPhase,  setReAuthPhase]  = useState('biometric');
  const [reAuthError,  setReAuthError]  = useState(null);

  // 2FA — TOTP authenticator (Google Authenticator / Microsoft Authenticator / Authy)
  const [googleUser,    setGoogleUser]    = useState(null);  // { sub, email, name }
  const [totpSecret,    setTotpSecret]    = useState('');    // temp during step 36 setup
  const [totpSetupCode, setTotpSetupCode] = useState('');    // verification code during setup
  const [totpEntryCode, setTotpEntryCode] = useState('');    // code during re-auth
  const [totpSetupError,setTotpSetupError]= useState('');
  const [totpEntryError,setTotpEntryError]= useState('');
  // Legacy PIN state kept to avoid breaking any remaining refs (unused after TOTP migration)
  const [pin2FA,       setPin2FA]       = useState('');
  const [pin2FAError,  setPin2FAError]  = useState('');
  const [pinSetup1,    setPinSetup1]    = useState('');
  const [pinSetup2,    setPinSetup2]    = useState('');
  const [pinSetupStep, setPinSetupStep] = useState(1);
  const [pinSetupError,setPinSetupError]= useState('');

  // Transaction face modal
  const [txModalVisible,   setTxModalVisible]   = useState(false);
  const [txModalPhase,     setTxModalPhase]     = useState('camera'); // 'camera' | 'voice' | 'biometric'
  const [txModalCountdown, setTxModalCountdown] = useState(RE_AUTH_COUNTDOWN);
  const [txModalLabel,     setTxModalLabel]     = useState('');
  const [txVoiceNum,       setTxVoiceNum]       = useState(1); // random number for voice challenge
  const txModalResolve = useRef(null);
  const txModalTimer   = useRef(null);

  // Recipient verification modal (QR → face → voice)
  const [recipientScanVisible,   setRecipientScanVisible]   = useState(false);
  const [recipientScanPhase,     setRecipientScanPhase]     = useState('qr'); // 'qr'|'face'|'voice'
  const [recipientScanAddress,   setRecipientScanAddress]   = useState('');
  const [recipientScanVoiceNum,  setRecipientScanVoiceNum]  = useState(1);
  const [recipientFaceCountdown, setRecipientFaceCountdown] = useState(3);
  const [recipientQrScanned,     setRecipientQrScanned]     = useState(false);
  const [showMyQR,               setShowMyQR]               = useState(false);
  const [sealCopied,             setSealCopied]             = useState(false);   // "✓ Copied" for 2 s (Oct 8, item A)
  const sealCopiedTimer = useRef(null);
  useEffect(() => () => clearTimeout(sealCopiedTimer.current), []);
  const recipientFaceTimer = useRef(null);
  const recipientCamRef    = useRef(null);

  // Animations
  const starScale    = useRef(new Animated.Value(1)).current;
  const starOpacity  = useRef(new Animated.Value(0.7)).current;
  const igScale      = useRef(new Animated.Value(0.3)).current;
  const igOpacity    = useRef(new Animated.Value(0)).current;
  const logoScale    = useRef(new Animated.Value(1)).current;
  const balScale     = useRef(new Animated.Value(1)).current;
  // Forge scene
  const hammerY      = useRef(new Animated.Value(0)).current;
  const hammerX      = useRef(new Animated.Value(0)).current;
  const hammerRot    = useRef(new Animated.Value(0)).current;
  const sparkOp      = useRef(new Animated.Value(0)).current;
  const forgeLogoScl = useRef(new Animated.Value(1.0)).current;
  const soundRef     = useRef(null);
  // Premium ambient animations
  const shimmerAnim  = useRef(new Animated.Value(0)).current;  // sweeps across cards/bars
  const breathAnim   = useRef(new Animated.Value(0)).current;  // ambient logo/seal breathing

  const [hammerHits, setHammerHits] = useState(0);

  // Camera
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = useRef(null);

  // Refs
  const addrRef              = useRef('');
  const pubKeyRef            = useRef('');
  const secKeyRef            = useRef('');
  const bgStartRef           = useRef(null);
  const bgTimer              = useRef(null);
  const appStateRef          = useRef(AppState.currentState);
  const reAuthTimer          = useRef(null);
  const faceAutoTimer        = useRef(null);
  const isIgnitedRef         = useRef(false);
  const destinationAfterAuth = useRef(0);
  const nextAfterLiveness    = useRef(3);
  const pinSetupReturnTo     = useRef(null);   // where to go after a PIN reset (null = first-time onboarding)
  // Stable refs for the hidden PIN TextInputs — must live at component scope, not
  // be recreated inside render blocks (a fresh {current:null} each render breaks focus).
  const pinEntryRef          = useRef(null);   // step 99 re-auth PIN entry
  // Oct device test — items 2 + 3
  const [unlockMode, setUnlockMode] = useState('device');   // 'device' | 'passcode' | 'either' (passcode.js)
  const unlockModeRef        = useRef('device');            // read by the step-99 effect before state settles
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeMsg,   setPasscodeMsg]   = useState('');
  const [hasAppPasscode, setHasAppPasscode] = useState(false);
  const [unlockSettingsVisible, setUnlockSettingsVisible] = useState(false);
  const [settingsAuthed, setSettingsAuthed] = useState(false);   // current method confirmed in this session of the sheet
  const [newPass1, setNewPass1] = useState('');
  const [newPass2, setNewPass2] = useState('');
  const [settingsMsg, setSettingsMsg] = useState('');
  const sealFromRef          = useRef(null);   // which seal screen (3 / 35) led to step 4 — its Back goes there
  const restoreReturnTo      = useRef(null);   // which screen opened Restore (51) — its Back goes there
  const pinSetupRef1         = useRef(null);   // step 36 create PIN
  const pinSetupRef2         = useRef(null);   // step 36 confirm PIN
  const livenessActive       = useRef(false);
  const livenessExpectedRef  = useRef(null);  // current number to say — readable in speech callbacks
  const voiceTimeoutRef      = useRef(null);  // fires after 15s to show tap fallback

  // ── Intro video ───────────────────────────────────────────────────────
  // Tester batch, item 3: on Samsung the intro stayed black. It used expo-av's
  // deprecated Video with no error/timeout/background handling, so ANY player
  // failure meant a silent black screen. Now: expo-video (already a dependency +
  // config plugin), and the intro can never trap the user — it is skipped on a
  // player error, if playback hasn't started within ~2.5 s (watchdog), and when
  // the app goes to the background (no black surface on reopen).
  const INTRO_WATCHDOG_MS = 2500;
  const introPlayer = useVideoPlayer(require('./assets/intro.mp4'), (p) => {
    p.loop = false;
    p.muted = false;
    p.volume = 1.0;
  });
  const introEndedRef = useRef(false);   // handleIntroEnd may be raised by several sources — act once

  // End intro — called on playback finish, skip tap, error, watchdog, or backgrounding
  const handleIntroEnd = async () => {
    if (introEndedRef.current) return;
    introEndedRef.current = true;
    try { introPlayer.pause(); } catch {}
    const firstTime = introFirstTime;
    await AsyncStorage.setItem('intro_seen_v1', '1').catch(() => {});
    setShowIntroVideo(false);
    setShowSkipBtn(false);
    // First ever launch → show About screen right after
    if (firstTime) {
      const aboutSeen = await AsyncStorage.getItem('about_seen_v1').catch(() => null);
      if (!aboutSeen) setShowAboutScreen(true);
    }
  };

  // Determine first-time and schedule skip button
  useEffect(() => {
    (async () => {
      const seen = await AsyncStorage.getItem('intro_seen_v1').catch(() => null);
      if (seen) {
        setIntroFirstTime(false);
      }
    })();
    // Set audio mode so video plays even on silent switch (iOS)
    Audio.setAudioModeAsync({ playsInSilentModeIOS: true, allowsRecordingIOS: false }).catch(() => {});
  }, []);

  // Drive the intro: play, finish → end; error → skip; not playing after
  // INTRO_WATCHDOG_MS → skip; app backgrounded → pause + skip.
  useEffect(() => {
    if (!showIntroVideo || IS_WEB) return;
    let started = false;
    const subs = [
      introPlayer.addListener('statusChange', ({ status }) => { if (status === 'error') handleIntroEnd(); }),
      introPlayer.addListener('playingChange', ({ isPlaying }) => { if (isPlaying) started = true; }),
      introPlayer.addListener('playToEnd', () => { handleIntroEnd(); }),
    ];
    try { introPlayer.play(); } catch { handleIntroEnd(); }
    const watchdog = setTimeout(() => { if (!started) handleIntroEnd(); }, INTRO_WATCHDOG_MS);
    const appSub = AppState.addEventListener('change', (next) => { if (next !== 'active') handleIntroEnd(); });
    return () => { clearTimeout(watchdog); subs.forEach((sub) => sub.remove()); appSub.remove(); };
  }, [showIntroVideo]);

  // ── Generate TOTP secret when step 36 is entered ─────────────────────
  useEffect(() => {
    if (onboardingStep !== 36) return;
    const secret = authenticator.generateSecret();
    setTotpSecret(secret);
    setTotpSetupCode('');
    setTotpSetupError('');
  }, [onboardingStep]);

  // ── Launch: check state chain ─────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        // Detect what actually unlocks this device — hardware presence alone isn't enough;
        // the sensor must also have credentials enrolled, otherwise it silently fails.
        const types    = await LocalAuthentication.supportedAuthenticationTypesAsync().catch(() => []);
        const enrolled = await LocalAuthentication.isEnrolledAsync().catch(() => false);

        const hasFingerprintHw = types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT);
        const hasFaceHw        = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION);

        const fingerprintReady = hasFingerprintHw && enrolled;
        const faceReady        = hasFaceHw && enrolled && !fingerprintReady;

        setHasFingerprint(fingerprintReady);
        setAuthMethod(fingerprintReady ? 'fingerprint' : faceReady ? 'face' : 'credential');

        // ── Security migration: move critical flags from AsyncStorage (plaintext) → SecureStore (hardware-backed) ──
        // AsyncStorage is readable by any privileged process on a rooted device.
        // SecureStore is backed by Android Keystore / iOS Secure Enclave — cannot be extracted.
        let biokey = await SecureStore.getItemAsync('biokey_v1').catch(() => null);
        if (!biokey) {
          const legacy = await AsyncStorage.getItem('biokey_v1').catch(() => null);
          if (legacy) {
            await SecureStore.setItemAsync('biokey_v1', legacy).catch(() => {});
            await AsyncStorage.removeItem('biokey_v1').catch(() => {});
            biokey = legacy;
          }
        }

        let ignited = await SecureStore.getItemAsync('formation_ignited').catch(() => null);
        if (!ignited) {
          const legacy = await AsyncStorage.getItem('formation_ignited').catch(() => null);
          if (legacy) {
            await SecureStore.setItemAsync('formation_ignited', legacy).catch(() => {});
            await AsyncStorage.removeItem('formation_ignited').catch(() => {});
            ignited = legacy;
          }
        }

        // About screen shown after intro video on first launch (handled in handleIntroEnd)

        // Unlock method (phone lock / app passcode / either) must be known BEFORE the
        // lock screen auto-fires anything (Oct device test, item 2).
        const mode = await passcodeStore.getMode().catch(() => 'device');
        unlockModeRef.current = mode; setUnlockMode(mode);
        setHasAppPasscode(await passcodeStore.hasPasscode().catch(() => false));

        if (biokey === '1') {
          isIgnitedRef.current = ignited === '1';
          // Not-yet-ignited returning user → the clean invite-code + IGNITE screen
          // (step 4), NOT the old suns/KYC formation screen (step 5).
          destinationAfterAuth.current = ignited === '1' ? 0 : 4;
          setReAuthPhase('biometric');
          setReAuthError(null);
          setOnboardingStep(99);
        } else {
          // Identity is the on-device keypair (already generated above). No
          // third-party login — a new user goes straight to the Oath, then the
          // body seal, then the invite-code + faucet ignition.
          setOnboardingStep(12);
        }
      } catch {
        // Any unexpected failure → go to welcome screen so the app always starts
        setOnboardingStep(10);
      }
    })();
  }, []);

  // ── Per-network wallet storage ─────────────────────────────────────────
  // SecureStore = Android Keystore-backed encrypted storage. Key never lives in
  // a plain SQLite file — Gap 2 closed.
  //
  // Each network has its OWN wallet, keyed by network name — a testnet wallet
  // must NEVER appear on mainnet and vice-versa. `walletKey('mainnet')` and
  // `walletKey('testnet')` are fully independent SecureStore slots.
  const walletKey = (net) => `keypair_v3_${net}`;

  const applyWalletToState = (kp) => {
    setAddress(kp.address);
    addrRef.current   = kp.address;
    pubKeyRef.current = kp.publicKey;
    secKeyRef.current = kp.secretKey;
  };

  const saveWallet = async (net, kp) => {
    await SecureStore.setItemAsync(walletKey(net), JSON.stringify(kp)).catch(() => {});
  };

  // Loads the wallet for `net`, or forges + persists a new one if this network
  // has never had one. MAINNET-ONLY: migrates an existing user's wallet from
  // the old, un-namespaced keys (pre-dating per-network storage) — testnet has
  // no legacy data since it never existed before.
  const loadOrCreateWallet = async (net) => {
    let raw = await SecureStore.getItemAsync(walletKey(net)).catch(() => null);

    if (!raw && net === 'mainnet') {
      let legacy = await SecureStore.getItemAsync('keypair_v3').catch(() => null);
      if (!legacy) {
        const legacyAsync = await AsyncStorage.getItem('keypair_v2').catch(() => null);
        if (legacyAsync) { legacy = legacyAsync; await AsyncStorage.removeItem('keypair_v2').catch(() => {}); }
      }
      if (legacy) { raw = legacy; await saveWallet(net, JSON.parse(legacy)); }
    }

    const kp = raw ? JSON.parse(raw) : createKeypair();
    if (!raw) await saveWallet(net, kp);   // first time on this network — forge + persist
    return kp;
  };

  // ── Sync ledger ───────────────────────────────────────────────────────
  const sync = async () => {
    const addr = addrRef.current;
    if (!addr) return;
    if (IS_WEB) return; // backend not reachable in web preview — skip silently
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000); // 8s timeout
      const [lr, ur] = await Promise.all([
        fetch(`${BACKEND_URL}/ledger`,    { signal: ctrl.signal }),
        fetch(`${BACKEND_URL}/usercount`, { signal: ctrl.signal }),
      ]);
      clearTimeout(timer);
      const ledger    = await lr.json();
      const { count } = await ur.json();
      setTxs(ledger);
      setUserCount(count);
      setClaimed(ledger.some(t => t.from === 'FAUCET' && t.to === addr));
      const bal = ledger.reduce((b, t) =>
        t.to === addr ? b + t.amount : t.from === addr ? b - t.amount : b, 0);
      setBalance(Math.max(0, parseFloat(bal.toFixed(2))));
      return true;
    } catch { return false; }
  };

  // Pull-to-refresh on the main screen (tester batch, item 9). The 60 s poll stays;
  // this just lets the user ask now. A failed pull says so instead of silently
  // leaving old numbers on screen.
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async () => {
    setRefreshing(true);
    let ok = false;
    try { ok = await sync(); } finally { setRefreshing(false); }
    if (ok === false) Alert.alert('Couldn\'t refresh', `Couldn't reach ${getNetwork() === 'testnet' ? 'TESTNET' : 'MAINNET'} — pull down to try again.`);
  };

  // ── Network + wallet — resolve the active network FIRST, then load (or
  // forge) THAT network's wallet. A single sequential effect — not two racing
  // mount effects — so the very first wallet loaded is always the one for the
  // persisted network, never a transient mainnet default.
  useEffect(() => {
    (async () => {
      try {
        await loadNetwork(AsyncStorage);
        const net = getNetwork();
        setNetworkState(net);
        const kp = await loadOrCreateWallet(net);
        applyWalletToState(kp);
      } catch {
        // Fallback: keep in memory only (lost on restart, but won't crash)
        applyWalletToState(createKeypair());
      }
    })();
  }, []);

  // Switch networks: persist the choice, flip BACKEND_URL immediately (every
  // existing fetch call site reads it live), load (or forge) THAT network's
  // own wallet — never carrying the old network's identity across — then
  // reload data from the new URL.
  //
  // Tester batch (items 5/1/9): the main-screen badge used to switch on ONE tap with
  // no freeze — a CLAIM tapped mid-switch could post the old wallet to the new
  // network, and the invite code typed for one network stayed pre-filled on the
  // other. Now the switch is frozen (switchingNet, same flag as the onboarding
  // picker), the invite code is cleared, and the old network's balance/ledger is
  // wiped from the screen BEFORE the new network's data is loaded — so nothing
  // from network A is ever shown under network B's label.
  const toggleNetwork = async () => {
    if (switchingNet) return;
    const next = network === 'mainnet' ? 'testnet' : 'mainnet';
    setSwitchingNet(true);
    try {
      await setNetwork(next, AsyncStorage);
      setNetworkState(next);
      resetNetworkView();
      const kp = await loadOrCreateWallet(next);
      applyWalletToState(kp);
      await sync();
    } finally {
      setSwitchingNet(false);
    }
  };

  // The badge never switches silently: going TO mainnet asks first (real money).
  const requestNetworkToggle = () => {
    if (switchingNet) return;
    if (network === 'testnet') {
      Alert.alert(
        'Switch to MAINNET — real money?',
        'MAINNET is the real network. Anything you claim or send there is real MONEY.\n\nStay on TESTNET if you are testing.',
        [
          { text: 'Stay on TESTNET', style: 'cancel' },
          { text: 'Switch to MAINNET', style: 'destructive', onPress: () => { toggleNetwork(); } },
        ],
      );
    } else {
      toggleNetwork();
    }
  };

  // Forget everything that belongs to the network we are leaving: the invite code
  // (it was typed for that network) and the displayed ledger/balance/claim state.
  const resetNetworkView = () => {
    setIgnitionCode('');
    setTxs([]); setBalance(0); setUserCount(0); setClaimed(false);
  };

  // Switch to an EXPLICIT network (the onboarding picker). Same primitives as
  // toggleNetwork — setNetwork + loadOrCreateWallet + applyWalletToState + sync —
  // just with a named target instead of a flip. No second storage scheme.
  const selectNetwork = async (net) => {
    if (net === network) return;
    // Freeze IGNITE + the picker for the whole switch: setNetwork flips BACKEND_URL
    // immediately, but the wallet for `net` isn't in state until applyWalletToState
    // below — a tap in that window would post the OLD address to the NEW network.
    setSwitchingNet(true);
    try {
      await setNetwork(net, AsyncStorage);
      setNetworkState(net);
      resetNetworkView();   // invite code + old network's numbers never carry over (tester batch, items 5/9)
      const kp = await loadOrCreateWallet(net);
      applyWalletToState(kp);
      await sync();
    } finally {
      setSwitchingNet(false);
    }
  };
  // The user tapped a network on the ignition screen — record the choice, then switch.
  const chooseNetwork = async (net) => { setNetworkChosen(true); await selectNetwork(net); };

  // TESTNET is the beta default: the moment the ignition screen appears, if the
  // user hasn't picked yet, ACTUALLY switch to testnet (not just highlight) so the
  // IGNITE POST always goes to the network shown on screen — getNetwork() ==='testnet'
  // before any claim can fire.
  useEffect(() => {
    if (onboardingStep === 4 && !networkChosen && network !== 'testnet') {
      selectNetwork('testnet');
    }
  }, [onboardingStep]);

  useEffect(() => {
    if (!address) return;
    if (IS_WEB) return; // no polling on web preview
    sync();
    const iv = setInterval(sync, 60_000);   // clay tablets update every minute
    return () => clearInterval(iv);
  }, [address]);

  // ── AppState: penalty + re-lock ───────────────────────────────────────
  useEffect(() => {
    const sub = AppState.addEventListener('change', async (next) => {
      const prev = appStateRef.current;
      if (prev === 'active' && next === 'background') {
        bgStartRef.current = Date.now();
        bgTimer.current = setTimeout(applyPenalty, DISCONNECT_GRACE_MS);
      }
      if (next === 'active') {
        clearTimeout(bgTimer.current);
        const away = bgStartRef.current ? Date.now() - bgStartRef.current : 0;
        bgStartRef.current = null;
        // Only re-lock after a real absence (5 min). Quick app-switches — copying
        // an address, taking a call, checking a message — no longer force a full
        // fingerprint + PIN dance every time the app comes back to the foreground.
        if (away > REAUTH_AWAY_MS && bioKeyActive) {
          clearReAuthTimer();
          // Not-yet-ignited user → clean invite + IGNITE screen (4), not suns/KYC (5).
          destinationAfterAuth.current = isIgnitedRef.current ? 0 : 4;
          setReAuthPhase('biometric');
          setReAuthError(null);
          setOnboardingStep(99);
        }
      }
      appStateRef.current = next;
    });
    return () => sub.remove();
  }, [bioKeyActive]);

  const applyPenalty = async () => {
    try {
      // Don't punish someone whose wallet isn't fully live yet: if the signing key
      // hasn't loaded, or the user never ignited, a "penalty" would either be an
      // invalid (unsignable) transaction or an unfair charge. Skip in those cases.
      if (!secKeyRef.current || !isIgnitedRef.current) return;
      const from = addrRef.current;
      const amt  = BASE_PENALTY * 2;
      const ts   = Date.now();
      const sig  = signTx(from, RESERVE_ADDRESS, amt, ts, secKeyRef.current);
      await fetch(`${BACKEND_URL}/transaction`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from, to: RESERVE_ADDRESS, amount: amt,
          reason: 'disconnect_penalty', signature: sig,
          publicKey: pubKeyRef.current, timestamp: ts,
        }),
      });
    } catch {}
  };

  // (4D web-only debug inspector removed — it referenced deleted formation state.)

  // ── Star pulse animation (ignition screen) ───────────────────────────
  useEffect(() => {
    if (onboardingStep === 6) {
      const loop = Animated.loop(
        Animated.parallel([
          Animated.sequence([
            Animated.timing(starScale,   { toValue: 1.18, duration: 1600, useNativeDriver: NATIVE_DRIVER }),
            Animated.timing(starScale,   { toValue: 1.0,  duration: 1600, useNativeDriver: NATIVE_DRIVER }),
          ]),
          Animated.sequence([
            Animated.timing(starOpacity, { toValue: 1.0, duration: 1600, useNativeDriver: NATIVE_DRIVER }),
            Animated.timing(starOpacity, { toValue: 0.5, duration: 1600, useNativeDriver: NATIVE_DRIVER }),
          ]),
        ])
      );
      loop.start();
      return () => loop.stop();
    }
  }, [onboardingStep]);

  // ── Ignition entrance animation ───────────────────────────────────────
  useEffect(() => {
    if (onboardingStep === 6) {
      Animated.sequence([
        Animated.timing(igOpacity, { toValue: 1, duration: 600, useNativeDriver: NATIVE_DRIVER }),
        Animated.spring(igScale,   { toValue: 1, friction: 4, tension: 40, useNativeDriver: NATIVE_DRIVER }),
      ]).start();

    }
  }, [onboardingStep]);

  // ── Logo gentle pulse on main screen ─────────────────────────────────
  useEffect(() => {
    if (onboardingStep !== 0) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(logoScale, { toValue: 1.06, duration: 2200, useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(logoScale, { toValue: 1.0,  duration: 2200, useNativeDriver: NATIVE_DRIVER }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [onboardingStep]);

  // ── Balance flash when amount changes ────────────────────────────────
  useEffect(() => {
    Animated.sequence([
      Animated.timing(balScale, { toValue: 1.1,  duration: 180, useNativeDriver: NATIVE_DRIVER }),
      Animated.spring(balScale, { toValue: 1.0, friction: 3, tension: 40, useNativeDriver: NATIVE_DRIVER }),
    ]).start();
  }, [balance]);

  // ── Ambient shimmer sweep — loops forever, drives glass-card highlight ──
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(shimmerAnim, { toValue: 1, duration: 3200, useNativeDriver: NATIVE_DRIVER })
    );
    loop.start();
    return () => loop.stop();
  }, []);

  // ── Breathing aura — drives PulseRing offset on key icons ───────────────
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(breathAnim, { toValue: 1, duration: 2400, useNativeDriver: NATIVE_DRIVER }),
      Animated.timing(breathAnim, { toValue: 0, duration: 2400, useNativeDriver: NATIVE_DRIVER }),
    ]));
    loop.start();
    return () => loop.stop();
  }, []);

  // ── Load anvil strike sound once on mount ────────────────────────────
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await Audio.setAudioModeAsync({ playsInSilentModeIOS: true });
        const { sound } = await Audio.Sound.createAsync(
          require('./assets/anvil.wav'),
          { shouldPlay: false, volume: 0.55 }
        );
        if (mounted) soundRef.current = sound;
      } catch {
        // File not found or device error — animation still works, just no sound
      }
    })();
    return () => {
      mounted = false;
      soundRef.current?.unloadAsync();
    };
  }, []);

  // ── Core hammer strike: animation + sound at given volume ───────────────
  const strikeHammer = async (vol = 0.55) => {
    if (soundRef.current) {
      try {
        await soundRef.current.setVolumeAsync(vol);
        await soundRef.current.replayAsync();
      } catch {}
    }
    Animated.parallel([
      // Arc DOWN — head sweeps from upper-right to anvil
      Animated.sequence([
        Animated.timing(hammerY,      { toValue: 107, duration: 160, useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(hammerY,      { toValue: 0,   duration: 300, useNativeDriver: NATIVE_DRIVER }),
      ]),
      // Tiny X nudge — head stays centred over anvil
      Animated.sequence([
        Animated.timing(hammerX,      { toValue: 5,   duration: 160, useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(hammerX,      { toValue: 0,   duration: 300, useNativeDriver: NATIVE_DRIVER }),
      ]),
      // CW swing (overhead arc feel)
      Animated.sequence([
        Animated.timing(hammerRot,    { toValue: 1,   duration: 160, useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(hammerRot,    { toValue: 0,   duration: 300, useNativeDriver: NATIVE_DRIVER }),
      ]),
      Animated.sequence([
        Animated.timing(sparkOp,      { toValue: 1,   duration: 60,  useNativeDriver: NATIVE_DRIVER }),
        Animated.timing(sparkOp,      { toValue: 0,   duration: 560, useNativeDriver: NATIVE_DRIVER }),
      ]),
      Animated.sequence([
        Animated.spring(forgeLogoScl, { toValue: 1.12, speed: 60, bounciness: 2, useNativeDriver: NATIVE_DRIVER }),
        Animated.spring(forgeLogoScl, { toValue: 1.0,  speed: 20, bounciness: 8, useNativeDriver: NATIVE_DRIVER }),
      ]),
    ]).start();
  };

  // ── Auto-hammer loop: fires every 2.2s while on formation screen ─────────
  useEffect(() => {
    if (onboardingStep !== 5) return;
    // First strike immediately on screen mount, then loop
    strikeHammer(0.55);
    const interval = setInterval(() => strikeHammer(0.55), 2200);
    return () => clearInterval(interval);
  }, [onboardingStep]);

  // ── Manual hammer strike (check-in / identity card fill) ─────────────────
  // Volume starts at 0.55 and drops 0.12 per manual hit → stays audible.
  useEffect(() => {
    if (hammerHits === 0) return;
    const vol = Math.max(0.25, 0.55 - (hammerHits - 1) * 0.06);
    strikeHammer(vol);
  }, [hammerHits]);

  // ── Re-auth countdown ─────────────────────────────────────────────────
  const clearReAuthTimer = () => {
    if (reAuthTimer.current) { clearInterval(reAuthTimer.current); reAuthTimer.current = null; }
  };

  useEffect(() => {
    if (onboardingStep === 99) {
      // Auto-fire the phone-lock prompt on entry — TRY AGAIN handles retries. Not in
      // 'passcode' mode: there the app passcode is the only way in.
      setPasscodeInput(''); setPasscodeMsg('');
      if (unlockModeRef.current !== 'passcode') runBiometricReAuth();
    }
    return () => clearReAuthTimer();
  }, [onboardingStep]); // intentionally only onboardingStep — retry uses TRY AGAIN button

  // ── Shared unlock helpers (Oct device test, items 1 + 2) ────────────────
  // "Use phone PIN / pattern instead": Android's own credential screen (native
  // modules/device-credential) — works even where the fingerprint prompt shows no PIN button.
  const usePhoneCredential = async (title) => {
    const r = await confirmDeviceCredential(title, 'Use your phone PIN, pattern or password');
    if (r.success) return true;
    if (r.error === 'not_enrolled') Alert.alert('No screen lock', 'This phone has no PIN, pattern or password. Set one in your device settings first.');
    else if (r.error === 'not_available') Alert.alert('Not available', 'This version of the app cannot open your phone PIN screen. Use your fingerprint, or update the app.');
    return false;
  };

  // After the PHONE lock (or the app passcode) said yes on the lock screen: the
  // legacy authenticator step if one is linked, otherwise straight in.
  const afterPhoneUnlock = async () => {
    const totpExists = await hasTotpSetup();
    if (totpExists) {
      setTotpEntryCode('');
      setTotpEntryError('');
      setReAuthPhase('pin'); // 'pin' phase renders TOTP entry
    } else {
      setReAuthPhase('done');
      setOnboardingStep(destinationAfterAuth.current);
    }
  };

  const reAuthWithPhoneCredential = async () => {
    if (await usePhoneCredential('Unlock MONEY')) await afterPhoneUnlock();
  };

  // App passcode check (step 99 + seal-confirm modal). Feedback never says which digit was wrong.
  const tryPasscode = async (onOk) => {
    const code = passcodeInput;
    setPasscodeInput('');
    const r = await passcodeStore.verify(code);
    if (r.ok) { setPasscodeMsg(''); await onOk(); return; }
    if (r.reason === 'locked') setPasscodeMsg(`Too many wrong tries — try again in ${fmtWait(r.waitMs)}.`);
    else if (r.reason === 'none') setPasscodeMsg('No app passcode is set on this phone — use your phone lock.');
    else setPasscodeMsg(r.waitMs ? `Wrong passcode. Wait ${fmtWait(r.waitMs)} before the next try.`
      : `Wrong passcode. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left before a wait.`);
  };

  // ── Unlock-method settings (item 2) ─────────────────────────────────────
  // Changing anything first requires the CURRENT method (phone lock and/or passcode).
  const openUnlockSettings = () => {
    setSettingsAuthed(false); setSettingsMsg(''); setPasscodeInput(''); setPasscodeMsg('');
    setNewPass1(''); setNewPass2('');
    setUnlockSettingsVisible(true);
  };
  const closeUnlockSettings = () => {
    setUnlockSettingsVisible(false); setSettingsAuthed(false);
    setNewPass1(''); setNewPass2(''); setPasscodeInput('');
  };
  const settingsAuthWithPhone = async () => {
    try {
      const r = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Confirm it\'s you to change how MONEY unlocks',
        cancelLabel: 'Cancel', disableDeviceFallback: false,
      });
      if (r.success || await usePhoneCredential('Confirm it\'s you to change how MONEY unlocks')) setSettingsAuthed(true);
    } catch {}
  };
  const chooseUnlockMode = async (mode) => {
    if (!settingsAuthed) return;
    try {
      await passcodeStore.setMode(mode);   // enforces: passcode exists; "passcode only" needs the 24-word backup
      unlockModeRef.current = mode; setUnlockMode(mode);
      setSettingsMsg(mode === 'device' ? 'Unlocking with your phone lock only.' : mode === 'passcode' ? 'Unlocking with your app passcode only.' : 'Unlocking with your phone lock OR your app passcode.');
    } catch (e) { setSettingsMsg(e.message); }
  };
  const saveAppPasscode = async () => {
    if (!settingsAuthed) return;
    if (!passcodeStore.isValidPasscode(newPass1)) { setSettingsMsg(`Use ${passcodeStore.MIN_LEN}–${passcodeStore.MAX_LEN} digits.`); return; }
    if (newPass1 !== newPass2) { setSettingsMsg('The two passcodes don\'t match.'); setNewPass2(''); return; }
    setSettingsMsg('Saving…');
    try {
      await passcodeStore.setPasscode(newPass1);
      setHasAppPasscode(true); setNewPass1(''); setNewPass2('');
      setSettingsMsg('App passcode saved. Choose below when it is used.');
    } catch (e) { setSettingsMsg(e.message); }
  };

  // Leave Restore (51) → wherever opened it (the wallet when opened from there).
  const leaveRestore = () => {
    setSeedInput(''); setRestorePreview(null);
    const back = restoreBackTarget(restoreReturnTo.current, isIgnitedRef.current);
    restoreReturnTo.current = null;
    setOnboardingStep(back);
  };

  // Open Restore (51) remembering where we came from (item 3).
  const openRestore = (from) => {
    restoreReturnTo.current = from;
    setSeedInput(''); setRestorePreview(null);
    setOnboardingStep(51);
  };

  const runBiometricReAuth = async () => {
    // On web biometrics don't exist — pass through automatically
    if (IS_WEB) {
      setReAuthPhase('done');
      const dest = destinationAfterAuth.current ?? 0;
      setOnboardingStep(dest);
      return;
    }
    setReAuthError(null);
    try {
      // Check that ANY device credential exists — a screen-lock PIN/pattern/password
      // counts, not just biometrics. (Tester batch, item 7: isEnrolledAsync() is TRUE
      // only when a fingerprint/face is enrolled — on Android it checks
      // BIOMETRIC_WEAK — so a PIN-only phone was told "no PIN set up" on every
      // relaunch and could never open its wallet, although authenticateAsync below
      // accepts the device PIN.) getEnrolledLevelAsync() >= SECRET = some lock exists.
      const level = await LocalAuthentication.getEnrolledLevelAsync().catch(() => null);
      if (level === LocalAuthentication.SecurityLevel.NONE) {
        setReAuthError('This phone has no screen lock. Set a PIN, pattern or fingerprint in your device settings, then tap UNLOCK.');
        setReAuthPhase('biometric');
        return;
      }

      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Confirm your seal to enter the Swarm',
        cancelLabel: 'Cancel',
        disableDeviceFallback: false,
        fallbackLabel: 'Use PIN',
      });

      if (result.success) {
        await afterPhoneUnlock();
      } else if (result.error === 'lockout' || result.error === 'lockoutPermanent') {
        // Too many failed biometric attempts — the phone PIN still works
        setReAuthError('Too many failed fingerprint tries. Tap "Use phone PIN / pattern instead" below.');
        setReAuthPhase('biometric');
      } else if (result.error === 'userCancel' || result.error === 'systemCancel') {
        // User dismissed — just show TRY AGAIN with no error
        setReAuthPhase('biometric');
      } else if (result.error === 'not_enrolled' || result.error === 'passcode_not_set') {
        setReAuthError('This phone has no screen lock. Set a PIN, pattern or fingerprint in your device settings, then tap UNLOCK.');
        setReAuthPhase('biometric');
      } else {
        setReAuthError(result.error ? `Auth failed: ${result.error}` : null);
        setReAuthPhase('biometric');
      }
    } catch (e) {
      setReAuthError('Could not open authentication. Please try again.');
      setReAuthPhase('biometric');
    }
  };

  // (Formation data load + daily check-in removed with the suns mechanic.)

  // ── 2FA — MONEY PIN ──────────────────────────────────────────────────
  // The PIN is never stored raw — only its SHA-256 hash survives in SecureStore.
  // ── TOTP helpers ─────────────────────────────────────────────────────
  const saveTotpSecret = async (secret) => {
    await SecureStore.setItemAsync('totp_secret_v1', secret).catch(() => {});
  };

  const hasTotpSetup = async () => {
    const s = await SecureStore.getItemAsync('totp_secret_v1').catch(() => null);
    return !!s;
  };

  // Called from step 36 when user scans QR and enters the first 6-digit code
  const confirmTotpSetup = async () => {
    if (totpSetupCode.length < 6) { setTotpSetupError('Enter the 6-digit code from your authenticator app'); return; }
    let valid = false;
    try { valid = authenticator.check(totpSetupCode, totpSecret); } catch {}
    if (!valid) { setTotpSetupError('Wrong code — check your authenticator app and try again'); setTotpSetupCode(''); return; }
    await saveTotpSecret(totpSecret);
    setTotpSetupCode(''); setTotpSetupError('');
    const returnTo = pinSetupReturnTo.current;
    if (returnTo !== null) {
      pinSetupReturnTo.current = null;
      Alert.alert('Authenticator linked 🔐', 'Your 2FA has been updated successfully.');
      setOnboardingStep(returnTo);
    } else {
      setOnboardingStep(4); // → Seal complete (first-time onboarding)
    }
  };

  // ── TOTP recovery — lost access to authenticator app ─────────────────
  // Re-confirms biometric first, then wipes old secret and re-runs step 36.
  const startTotpReset = async () => {
    if (!IS_WEB) {
      try {
        // Any screen lock counts (Oct device test, item 1b — isEnrolledAsync is biometrics-only).
        const level = await LocalAuthentication.getEnrolledLevelAsync().catch(() => null);
        if (level === LocalAuthentication.SecurityLevel.NONE) { setTotpEntryError('Set a PIN, pattern or fingerprint on this phone first, then reset.'); return; }
        const r = await LocalAuthentication.authenticateAsync({
          promptMessage: 'Confirm it\'s you to re-link your authenticator',
          cancelLabel: 'Cancel', disableDeviceFallback: false,
        });
        if (!r.success && !(await usePhoneCredential('Confirm it\'s you to re-link your authenticator'))) return;
      } catch { return; }
    }
    await SecureStore.deleteItemAsync('totp_secret_v1').catch(() => {});
    setTotpEntryCode(''); setTotpEntryError('');
    pinSetupReturnTo.current = destinationAfterAuth.current ?? 0;
    setOnboardingStep(36);
  };

  // Called from step 99 when user submits their TOTP code
  const submitTotp2FA = async () => {
    if (totpEntryCode.length < 6) { setTotpEntryError('Enter the 6-digit code'); return; }
    const secret = await SecureStore.getItemAsync('totp_secret_v1').catch(() => null);
    if (!secret) { startTotpReset(); return; }
    let valid = false;
    try { valid = authenticator.check(totpEntryCode, secret); } catch {}
    if (valid) {
      setTotpEntryCode(''); setTotpEntryError('');
      setReAuthPhase('done');
      const dest = destinationAfterAuth.current;
      setOnboardingStep(dest);
    } else {
      setTotpEntryCode('');
      setTotpEntryError('Wrong code — check your authenticator app and try again');
    }
  };

  // Legacy stubs — kept so any remaining call-sites don't crash
  const submitPin2FA = submitTotp2FA;
  const hasPinSetup  = hasTotpSetup;

  // (Mission + identity-field helpers and melt-score derivation removed with the suns mechanic.)

  // ── Photo quality gate ────────────────────────────────────────────────
  // Returns a rejection message string, or null if the photo passes.
  // Brightness proxy: JPEG compresses near-black frames very tightly,
  // so (base64.length / pixel_count) drops extremely low in total darkness.
  // Threshold calibrated for quality:0.15 captures — at that compression level
  // a well-lit indoor face sits around 0.04–0.10; a pitch-black frame sits ~0.008.
  // We only reject frames that are essentially blank/dark (< 0.012).
  // Resolution: front cameras should produce at least 400×400.
  const checkPhotoQuality = (photo) => {
    if (!photo) return null; // no photo object → skip check
    const { width: pw, height: ph, base64 } = photo;
    if (pw && ph && (pw < 400 || ph < 400)) {
      return '⚠️ Resolution too low — move closer or clean your lens';
    }
    if (base64 && pw && ph) {
      const ratio = base64.length / (pw * ph);
      if (ratio < 0.012) {
        return '⚠️ Too dark — find better lighting and try again';
      }
    }
    return null; // passed
  };

  const [ignitionCode, setIgnitionCode] = useState('');

  // ── Ignition / claim plumbing (tester batch, items 5 + 1) ──────────────
  const netName = (n) => (n === 'testnet' ? 'TESTNET' : 'MAINNET');

  // POST a faucet claim and classify the answer HONESTLY:
  //   'ok'          — the server accepted it
  //   'rejected'    — the server answered with a reason (bad/used code, throttled, …)
  //   'unreachable' — no answer we can read: offline, timeout, or a non-JSON page
  //                   (e.g. a Cloudflare/nginx error page) — the server never told us yes.
  const postIgnition = async (body) => {
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), 10_000);   // never hang on a slow connection
    try {
      const res = await fetch(`${BACKEND_URL}/transaction`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: controller.signal, body: JSON.stringify(body),
      });
      let data;
      try { data = await res.json(); } catch { return { kind: 'unreachable' }; }   // non-JSON = not an answer
      if (data && data.success) return { kind: 'ok' };
      return { kind: 'rejected', error: (data && data.error) || `HTTP ${res.status}` };
    } catch {
      return { kind: 'unreachable' };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  // After an 'unreachable', the request MAY still have landed (only the reply was lost).
  // Check the ledger before telling the user anything: true = landed, false = not
  // there, null = could not check either.
  const ignitedOnServer = async (addr) => {
    try {
      const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`${BACKEND_URL}/ledger`, { signal: ctrl.signal });
      clearTimeout(t);
      const ledger = await res.json();
      return Array.isArray(ledger) ? ledger.some((tx) => tx.from === 'FAUCET' && tx.to === addr) : null;
    } catch { return null; }
  };

  // ── 🛂 Human check (About card) — READ-ONLY: status + routing, no mint logic ──
  // ✅/⏳ per network come from that network's ledger (a FAUCET → wallet entry, the
  // same proof ignitedOnServer uses); the result is cached on the phone for display
  // only. The passport button follows GET /ignite/self/status on that network.
  const [humanStatus, setHumanStatus] = useState(null);   // mergeStatus().shown
  const [humanGate,   setHumanGate]   = useState({});     // { [net]: status body | null }
  const [humanBusy,   setHumanBusy]   = useState(false);
  const walletCodeInputRef = useRef(null);
  const focusWalletCodeRef = useRef(false);
  // About jump-chips: where each card sits in the scroll content, and the chip bar height.
  const aboutScrollRef = useRef(null);
  const aboutY = useRef({});
  const aboutChipsH = useRef(0);
  const keyboardOpen = useKeyboardOpen();
  // The lock screen always wins (routeOf) — and after an unlock you land on the Wallet tab.
  useEffect(() => { if (onboardingStep === 99) setMainTab('wallet'); }, [onboardingStep]);

  // GET → parsed JSON, or null for anything that isn't a readable 2xx JSON answer.
  const getJson = async (url, ms = 8000) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; } finally { clearTimeout(t); }
  };

  const checkHumanStatus = async () => {
    if (IS_WEB) return;
    setHumanBusy(true);
    try {
      const urls = { testnet: TESTNET_URL, mainnet: MAINNET_URL };
      const fresh = {}, gate = {};
      await Promise.all(humanCheck.NETWORKS.map(async (net) => {
        // Read-only peek at the stored PUBLIC address — never forges a wallet here.
        let wallet = humanCheck.walletAddress(await SecureStore.getItemAsync(walletKey(net)).catch(() => null));
        if (!wallet && net === getNetwork() && addrRef.current) wallet = addrRef.current;
        let state = 'none';
        if (wallet) {
          state = humanCheck.joinedFromTxs(await getJson(`${urls[net]}/tx?from=FAUCET&to=${wallet}&limit=1`), wallet);
          if (state === 'unknown') state = humanCheck.joinedFromTxs(await getJson(`${urls[net]}/ledger`, 10_000), wallet);
        }
        fresh[net] = { wallet, state };
        gate[net] = await getJson(`${urls[net]}/ignite/self/status`);
      }));
      let cache = null;
      try { cache = JSON.parse(await AsyncStorage.getItem(humanCheck.CACHE_KEY)); } catch {}
      const { shown, nextCache } = humanCheck.mergeStatus(fresh, cache, Date.now());
      await AsyncStorage.setItem(humanCheck.CACHE_KEY, JSON.stringify(nextCache)).catch(() => {});
      setHumanStatus(shown);
      setHumanGate(gate);
      // A passport ignition lands server-side — let the wallet pick it up too.
      if (shown[getNetwork()] && shown[getNetwork()].state === 'yes') sync();
    } finally {
      setHumanBusy(false);
    }
  };

  // Check whenever About opens, and again when the user comes back from the Self app.
  useEffect(() => {
    if (!showAboutScreen && !(onboardingStep === 0 && mainTab === 'human')) return undefined;
    checkHumanStatus();
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') checkHumanStatus(); });
    return () => sub.remove();
  }, [showAboutScreen, mainTab, onboardingStep]);

  // "I have a beta code" from the wallet → land on the existing invite-code box.
  useEffect(() => {
    if (showAboutScreen || mainTab !== 'wallet' || !focusWalletCodeRef.current) return undefined;
    focusWalletCodeRef.current = false;
    const t = setTimeout(() => { try { walletCodeInputRef.current && walletCodeInputRef.current.focus(); } catch {} }, 400);
    return () => clearTimeout(t);
  }, [showAboutScreen, mainTab]);

  const verifyWithPassport = async () => {
    const net = getNetwork();
    const wallet = addrRef.current;
    if (!wallet) return;
    const go = await confirmAsync(
      `Verify on ${humanCheck.NET_LABEL[net]}?`,
      `${humanCheck.TEXT.privacy}\n\nWallet: ${wallet}`,
      'Open Self',
    );
    if (!go) return;
    const j = await getJson(`${BACKEND_URL}/ignite/self/link?wallet=${wallet}`);
    if (getNetwork() !== net || addrRef.current !== wallet) {
      return Alert.alert('Network changed', 'The network changed while you were confirming — nothing was opened.');
    }
    if (!humanCheck.isSelfLink(j && j.link)) {
      return Alert.alert('Couldn\'t start the passport check', `${netName(net)} didn't send a Self link — nothing was opened. Use a beta code for now.`);
    }
    const { Linking } = require('react-native');
    try { await Linking.openURL(j.link); }
    catch { Alert.alert('Couldn\'t open Self', 'Install the free Self app, then tap Verify again.'); }
  };

  // (claim() reuses the restore guard's confirmAsync(title, message, confirmText) below.)

  const triggerIgnition = async () => {
    // The network the screen shows MUST be the network we post to.
    const net = getNetwork();
    if (switchingNet || net !== network) {
      Alert.alert('One moment', 'The network is still switching — press IGNITE again in a second.');
      return;
    }
    const reward = calcReward(userCount);
    const ts  = Date.now();
    const sig = signTx('FAUCET', addrRef.current, reward, ts, secKeyRef.current);

    // Stable per-install device id — a defence-in-depth Sybil signal so one
    // phone can't seal many wallets through the official app.
    let deviceId = await SecureStore.getItemAsync('device_id_v1').catch(() => null);
    if (!deviceId) {
      deviceId = [...ExpoCrypto.getRandomBytes(16)].map(b => b.toString(16).padStart(2, '0')).join('');
      await SecureStore.setItemAsync('device_id_v1', deviceId).catch(() => {});
    }

    // Sybil firewall stays server-side. The signed public key below is the real,
    // stable per-identity signal the server keys off — image hashes were dropped
    // because hashing a raw photo can never match two captures of the same face,
    // so it gave the illusion of face-dedup without the substance.

    // Ignite locally — ONLY when the server said yes (or the ledger proves it landed).
    // (Tester batch: a timeout or a non-JSON error page used to "ignite" an empty
    // wallet locally, with nothing credited anywhere — no longer.)
    const igniteLocally = async () => {
      await SecureStore.setItemAsync('formation_ignited', '1').catch(() => {});
      isIgnitedRef.current = true;
      destinationAfterAuth.current = 0;
      setClaimed(true);
      setOnboardingStep(6);
    };

    const r = await postIgnition({
      from: 'FAUCET', to: addrRef.current, amount: reward,
      signature: sig, publicKey: pubKeyRef.current, timestamp: ts,
      // Invite (ignition) code — the server's one-per-human faucet gate.
      ignitionCode: ignitionCode ? ignitionCode.trim().toUpperCase() : undefined,
      deviceId,
    });
    if (r.kind === 'ok') {
      await igniteLocally();
    } else if (r.kind === 'rejected') {
      // Server explicitly rejected (bad/used code, throttle, duplicate seal…) — do NOT
      // ignite. The message names the network that said no.
      Alert.alert('⛔ Ignition Rejected', `Rejected by ${netName(net)}: ${friendlyServerError(r.error)}`);
    } else if (await ignitedOnServer(addrRef.current) === true) {
      // The reply was lost but the ledger shows the claim landed — that IS a success.
      await igniteLocally();
    } else {
      Alert.alert('Couldn\'t reach the network',
        `Couldn't reach the network — your code was not used.\n\nCheck your connection and press IGNITE again (${netName(net)}).`);
    }
  };

  // ── Face auto-capture countdown (onboarding) ──────────────────────────
  // requiresTap steps skip the interval entirely — capture fires on button tap.
  // Non-tap steps auto-capture after 3s.
  useEffect(() => {
    if (onboardingStep !== 2) {
      if (faceAutoTimer.current) clearInterval(faceAutoTimer.current);
      return;
    }
    const step = FACE_STEPS[faceStepIdx];
    if (step.requiresTap) return; // tap steps: no auto-countdown
    const countdown = faceStepIdx === 0 ? 5 : 3; // first step gets 5s to get in position
    setFaceCountdown(countdown);
    faceAutoTimer.current = setInterval(() => {
      setFaceCountdown(prev => {
        if (prev <= 1) { clearInterval(faceAutoTimer.current); captureFaceStepAuto(); return countdown; }
        return prev - 1;
      });
    }, 1000);
    return () => { if (faceAutoTimer.current) clearInterval(faceAutoTimer.current); };
  }, [onboardingStep, faceStepIdx, faceRetry]);


  const captureFaceStepAuto = async () => {
    // We still capture a frame so the user completes the pose ritual and we can
    // gate on a basic quality check (real lighting / resolution). We deliberately
    // do NOT hash the raw frame: a SHA-256 of an image changes completely with a
    // single pixel/lighting shift, so it can never match two photos of the same
    // face — it provided zero real Sybil protection while adding overhead.
    // True duplicate-person detection belongs server-side on face embeddings.
    try {
      if (cameraRef.current) {
        const photo = await cameraRef.current.takePictureAsync({ quality: 0.15, base64: false });
        const rejection = checkPhotoQuality(photo);
        if (rejection) {
          setPhotoRejectedMsg(rejection);
          setTimeout(() => setPhotoRejectedMsg(null), 2800);
          // Increment faceRetry → triggers the countdown useEffect to restart
          // the interval from scratch. Simply calling setFaceCountdown(3) is
          // not enough because the interval already cleared itself.
          setFaceRetry(r => r + 1);
          return;
        }
        setPhotoRejectedMsg(null);
      }
    } catch {}

    const next = faceStepIdx + 1;
    if (next >= FACE_STEPS.length) {
      // Voice liveness removed — go straight to the body seal (fingerprint/PIN).
      setOnboardingStep(hasFingerprint ? 3 : 35);
    } else {
      setFaceStepIdx(next);
      setFaceCountdown(3);
    }
  };

  // Voice-liveness removed entirely — it was English-only, failed in noise/accents,
  // and the tap fallback meant anyone could bypass it, so it provided no real
  // security while being the clunkiest part of onboarding. The face pose ritual
  // plus the body seal (fingerprint/PIN) remain as the liveness signal.

  // ── Fingerprint onboarding ────────────────────────────────────────────
  // Body seal confirmed → invite-code + ignite screen. Remembers which seal screen
  // we came from so step 4's Back returns there (Oct device test, item 3).
  const sealConfirmed = (fromStep) => {
    setPinSetup1(''); setPinSetup2(''); setPinSetupStep(1); setPinSetupError('');
    sealFromRef.current = fromStep;
    setOnboardingStep(4);
  };
  // Honest failure text (item 1c): never promise a "Use PIN" button the phone may not draw.
  const sealFailed = (r) => Alert.alert('Seal not confirmed',
    `Couldn't verify (${r.error || 'unknown'}). Try again, or tap "Use phone PIN / pattern instead" below.`);

  const testLeftThumb = async () => {
    if (IS_WEB) { setOnboardingStep(4); return; }
    const r = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Seal with your phone lock',
      promptDescription: 'Fingerprint, face, PIN, pattern or password',
      cancelLabel: 'Cancel', disableDeviceFallback: false, fallbackLabel: 'Use PIN',
    });
    if (r.success) sealConfirmed(3); else sealFailed(r);
  };

  const testRightThumb = async () => {
    if (IS_WEB) { setOnboardingStep(4); return; }
    const r = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Second seal — confirm again to lock it in',
      promptDescription: 'Fingerprint, face, PIN, pattern or password',
      cancelLabel: 'Cancel', disableDeviceFallback: false, fallbackLabel: 'Use PIN',
    });
    if (r.success) sealConfirmed(3); else sealFailed(r);
  };

  const testPin = async () => {
    if (IS_WEB) { setOnboardingStep(4); return; }
    const r = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Seal with your phone lock',
      promptDescription: 'Fingerprint, face, PIN, pattern or password',
      cancelLabel: 'Cancel', disableDeviceFallback: false, fallbackLabel: 'Use PIN',
    });
    if (r.success) sealConfirmed(35); else sealFailed(r);
  };

  // "Use phone PIN / pattern instead" on a seal screen
  const sealWithPhoneCredential = async (fromStep) => {
    if (await usePhoneCredential('Seal with your phone PIN or pattern')) sealConfirmed(fromStep);
  };

  // ── Complete Seal Setup → faucet ignition ─────────────────────────────
  const completeBioKeySetup = async () => {
    // The body seal (fingerprint/PIN) is real the moment biometric is confirmed,
    // so lock it in now. But DO NOT mark the wallet "ignited" here — ignition is
    // only earned when the server accepts the invite code. triggerIgnition sets
    // formation_ignited / isIgnitedRef inside igniteLocally on success (or a
    // genuine network failure), and on an explicit rejection (bad/used code) it
    // leaves the user on this screen to fix the code instead of falsely igniting.
    await SecureStore.setItemAsync('biokey_v1', '1').catch(() => {});
    setBioKeyActive(true);
    await triggerIgnition();
  };

  // ── Transaction face modal ────────────────────────────────────────────
  const clearTxModalTimer = () => {
    if (txModalTimer.current) { clearInterval(txModalTimer.current); txModalTimer.current = null; }
  };

  const runTxBiometric = async () => {
    if (IS_WEB) {
      setTxModalVisible(false);
      if (txModalResolve.current) { txModalResolve.current(true); txModalResolve.current = null; }
      return;
    }
    try {
      const r = await LocalAuthentication.authenticateAsync({
        promptMessage: txModalLabel || 'Confirm your seal',
        cancelLabel: 'Cancel', disableDeviceFallback: false, fallbackLabel: 'Use PIN',
      });
      if (r.success) txConfirmed();
      // On failure: stay on biometric — TRY AGAIN + "Use phone PIN / pattern instead" are visible
    } catch {
      // Keep buttons visible
    }
  };

  // The claim/send seal step said yes — by phone lock, phone PIN or app passcode.
  const txConfirmed = () => {
    setTxModalVisible(false);
    if (txModalResolve.current) { txModalResolve.current(true); txModalResolve.current = null; }
  };
  const txWithPhoneCredential = async () => {
    if (await usePhoneCredential(txModalLabel || 'Confirm your seal')) txConfirmed();
  };

  useEffect(() => {
    if (!txModalVisible) clearTxModalTimer();
    return () => clearTxModalTimer();
  }, [txModalVisible, txModalPhase]);

  const authenticateBioKey = (reason) => {
    if (!bioKeyActive) return Promise.resolve(true);
    if (IS_WEB) return Promise.resolve(true); // biometrics unavailable on web
    return new Promise(resolve => {
      txModalResolve.current = resolve;
      setTxModalLabel(reason);
      // Camera/face step removed — the face frame was never verified, it just
      // added a tap. Go straight to the real factor: device biometric / PIN.
      setTxModalPhase('biometric');
      setPasscodeInput(''); setPasscodeMsg('');
      setTxModalVisible(true);
      // Auto-fire the native auth dialog so confirming a trade is one action —
      // except in 'passcode' mode, where the app passcode is the way to confirm.
      if (unlockModeRef.current !== 'passcode') setTimeout(() => runTxBiometric(), 350);
    });
  };

  const cancelTxModal = () => {
    clearTxModalTimer();
    setTxModalVisible(false);
    if (txModalResolve.current) { txModalResolve.current(false); txModalResolve.current = null; }
  };

  // ── Recipient scan (QR only) ─────────────────────────────────────────
  // The old "scan their face" + "they say a number" steps verified nothing
  // (no photo was taken; the number was self-confirmed) — pure friction.
  // Reading the recipient's QR seal mark is the only step that does real work.
  const openRecipientScan = () => {
    if (!cameraPermission?.granted) {
      requestCameraPermission();
      return;
    }
    setRecipientScanAddress('');
    setRecipientScanPhase('qr');
    setRecipientQrScanned(false);
    setRecipientScanVisible(true);
  };

  const handleRecipientQrScanned = ({ data }) => {
    if (recipientQrScanned) return;
    const addr = (data || '').trim();
    if (!isValidSealMark(addr)) return; // not a valid seal mark
    setRecipientQrScanned(true);
    // QR scanned successfully → fill the recipient field and close.
    setRecipient(addr);
    setRecipientScanVisible(false);
  };

  const cancelRecipientScan = () => {
    setRecipientScanVisible(false);
  };

  // ── Claim & Send ──────────────────────────────────────────────────────
  // Tester batch (items 5/1): the main-screen claim shows AND checks the active
  // network — it names the network in a confirm step, refuses while a switch is in
  // flight or if the screen and the active network disagree, and re-checks right
  // before posting (the network or wallet could have changed during the seal prompt).
  const claim = async () => {
    if (!address) return Alert.alert('One moment', 'Your seal is still loading…');
    if (claimed) return;
    if (switchingNet) return Alert.alert('One moment', 'The network is still switching — try again in a second.');
    const net = getNetwork();
    if (net !== network) return Alert.alert('Network not ready', 'The screen and the active network disagree — nothing was sent. Try again in a second.');
    const go = await confirmAsync(
      `Claim on ${net === 'testnet' ? '🧪 TESTNET' : '🌐 MAINNET'}?`,
      `Your founding share will be claimed on ${netName(net)}${net === 'mainnet' ? ' — the REAL network' : ' (test money)'}.\n\nWallet: ${address}`,
      `Claim on ${netName(net)}`,
    );
    if (!go) return;
    const auth = await authenticateBioKey('Confirm seal to receive your founding share');
    if (!auth) return Alert.alert('Seal Required', 'Authentication cancelled.');
    if (getNetwork() !== net || addrRef.current !== address) {
      return Alert.alert('Network changed', 'The network changed while you were confirming — nothing was sent.');
    }
    const reward = calcReward(userCount);
    const ts  = Date.now();
    const sig = signTx('FAUCET', address, reward, ts, secKeyRef.current);
    const r = await postIgnition({
      from: 'FAUCET', to: address, amount: reward,
      signature: sig, publicKey: pubKeyRef.current, timestamp: ts,
      // Invite (ignition) code — the server's one-per-human faucet gate.
      ignitionCode: ignitionCode ? ignitionCode.trim().toUpperCase() : undefined,
    });
    if (r.kind === 'ok' || (r.kind === 'unreachable' && await ignitedOnServer(address) === true)) {
      setClaimed(true);
      Alert.alert('🎉 WELCOME, FOUNDING MEMBER!', `${fmt(reward)} MONEY on ${netName(net)}\nYour entry is inscribed on the tablets.\nWelcome to the Swarm.`);
      sync();
    } else if (r.kind === 'rejected') {
      Alert.alert('Claim failed', `Rejected by ${netName(net)}: ${friendlyServerError(r.error)}`);
    } else {
      Alert.alert('Couldn\'t reach the network', `Couldn't reach the network — your code was not used.\n\nCheck your connection and try again (${netName(net)}).`);
    }
  };

  const send = async () => {
    if (!recipient || !amount) return Alert.alert('Missing fields', 'Enter recipient seal mark and amount');
    const to = recipient.trim();
    // Guard against typos that would burn MONEY forever:
    if (!isValidSealMark(to)) {
      return Alert.alert(
        'Check the seal mark',
        'That does not look like a valid seal mark. A seal mark starts with "M_". Scan the recipient\'s QR code with the camera button to be sure.',
      );
    }
    if (to === address) {
      return Alert.alert('That\'s your own seal', 'You can\'t send MONEY to yourself.');
    }
    const amt = parseFloat(amount);
    if (isNaN(amt) || amt <= 0) return Alert.alert('Invalid', 'Amount must be positive');
    if (amt > balance) return Alert.alert('Insufficient balance');

    // Final confirmation — show exactly who is being paid and how much before
    // anything irreversible happens. Trades cannot be undone once inscribed.
    Alert.alert(
      'Confirm trade',
      `Send ${fmt(amt)} MONEY to:\n\n${to}\n\nThis cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Send', style: 'default', onPress: () => doSend(to, amt) },
      ],
    );
  };

  const doSend = async (to, amt) => {
    const auth = await authenticateBioKey(`Confirm trade of ${fmt(amt)} MONEY`);
    if (!auth) return Alert.alert('Seal Required', 'Trade cancelled.');
    try {
      const ts  = Date.now();
      const sig = signTx(address, to, amt, ts, secKeyRef.current);
      const res = await fetch(`${BACKEND_URL}/transaction`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: address, to, amount: amt, signature: sig, publicKey: pubKeyRef.current, timestamp: ts }),
      });
      const data = await res.json();
      if (data.success) {
        const sentTo = to;
        setRecipient(''); setAmount('');
        Alert.alert('✅ Trade inscribed', `${fmt(amt)} MONEY sent`);
        // offer to save a NEW recipient as a contact (no prompt if already saved)
        try { if (!(await contactStore.has(sentTo))) promptSaveContact(sentTo); } catch {}
      }
      else Alert.alert('Trade failed', data.error);
    } catch (e) { Alert.alert('The tablets are unreachable', e.message); }
  };

  // ── Address book handlers ───────────────────────────────────────────────
  const pickContact       = (addr) => { setRecipient(addr); setContactsVisible(false); };
  const promptSaveContact = (addr) => { setContactNick(''); setEditContactAddr(null); setSaveContactAddr(addr); };
  const startEditContact  = (c)    => { setEditContactAddr(c.address); setContactNick(c.nickname); setSaveContactAddr(c.address); };
  const nameLedgerAddr    = (addr) => {
    const hit = contacts.find((c) => c && normAddress(c.address) === normAddress(addr));
    hit ? startEditContact(hit) : promptSaveContact(addr);
  };
  const submitSaveContact = async () => {
    try {
      if (editContactAddr) await contactStore.rename(editContactAddr, contactNick);
      else                 await contactStore.add(contactNick, saveContactAddr);
      await refreshContacts();
      setSaveContactAddr(null); setEditContactAddr(null); setContactNick('');
    } catch (e) { Alert.alert('Could not save contact', e.message); }
  };
  const addManualContact = async () => {
    try { await contactStore.add(addNick, addAddr); await refreshContacts(); setAddNick(''); setAddAddr(''); }
    catch (e) { Alert.alert('Could not add contact', e.message); }
  };
  const deleteContact = (addr) => {
    Alert.alert('Delete contact?', 'This only removes the saved nickname — your MONEY and the ledger are untouched.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => { try { await contactStore.remove(addr); await refreshContacts(); } catch {} } },
    ]);
  };

  // Seal address: copy (shows "Copied" for 2 s) and share (tester feedback Oct 8, item A).
  // Only the public address — never anything secret.
  const copySeal = async () => {
    const ok = await copySealAddress(address, Clipboard);
    if (!ok) { Alert.alert('Copy failed', 'Could not copy your seal address. Use SHARE instead.'); return; }
    setSealCopied(true);
    clearTimeout(sealCopiedTimer.current);
    sealCopiedTimer.current = setTimeout(() => setSealCopied(false), 2000);
  };
  const shareSeal = () => { if (address) Share.share({ message: address }).catch(() => {}); };

  const invite = () => Share.share({
    message: `I just joined the Swarm.\nNo banks. No CEOs. Just people and phones.\n\nMy seal mark: ${address}\n\nMoney. For Everyone. Forever.`,
  }).catch(() => {});

  // ─────────────────────────────────────────────────────────────────────
  // ── SCREENS ───────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────

  // Auth label (Oct device test, item 1c): WHATEVER unlocks the phone unlocks the app —
  // fingerprint, face, PIN, pattern or password — so the wording names the phone lock,
  // not one sensor. (The icon still hints at the main sensor.)
  const authLabel = 'PHONE LOCK';
  const authHint  = 'Fingerprint, face, PIN, pattern or password — whatever unlocks your phone.';
  const AuthIcon = ({ size, color }) =>
    authMethod === 'fingerprint' ? <ThumbprintIcon size={size} color={color} />
    : authMethod === 'face'      ? <EyeIcon        size={size} color={color} />
    : <LockIcon                  size={size} color={color} />;

  // ── 4D Holographic Engine (web-only, no-ops on native) ──────────────────
  useHoloBackground();
  useHoloTransition(onboardingStep);

  // Loading
  // ── Intro video splash — plays on every launch, skip after 3s (non-first) ──
  if (showIntroVideo && !IS_WEB) {
    return (
      <View style={{ flex: 1, backgroundColor: '#000' }}>
        <VideoView
          player={introPlayer}
          style={StyleSheet.absoluteFill}
          contentFit="contain"
          nativeControls={false}
        />
        {/* Skip button — appears after 3s on subsequent launches only */}
        {showSkipBtn && (
          <TouchableOpacity
            style={{
              position: 'absolute', bottom: 60, alignSelf: 'center',
              paddingHorizontal: 28, paddingVertical: 10,
              borderWidth: 1, borderColor: 'rgba(212,175,55,0.6)',
              borderRadius: 24, backgroundColor: 'rgba(0,0,0,0.5)',
            }}
            onPress={handleIntroEnd}
          >
            <Text style={{ color: '#D4AF37', fontSize: 14, letterSpacing: 2, fontWeight: '600' }}>
              SKIP  →
            </Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  if (onboardingStep === null) {
    return (
      <SafeAreaView style={[s.root, { backgroundColor: '#0E0700' }]}>
        <View style={s.fullCenter}>
          <Text style={s.loadingText}>Reading the tablets…</Text>
        </View>
      </SafeAreaView>
    );
  }

  // ── About / Transparency screen ───────────────────────────────────────
  // Shows once on first launch; always accessible via link in main app.
  const closeAboutScreen = async () => {
    await AsyncStorage.setItem('about_seen_v1', '1').catch(() => {});
    setShowAboutScreen(false);
  };

  // ── About + Human pieces (shared) ─────────────────────────────────────
  // In the wallet, About and the 🛂 human check are two tabs. On the FIRST-LAUNCH
  // About (no wallet yet, no tab bar) the human card sits inline under the chips.
  const route = routeOf({ introActive: showIntroVideo && !IS_WEB, onboardingStep, showAboutScreen });
  const aboutInline = route === 'about-first';
  const openLink = (url) => { const { Linking } = require('react-native'); Linking.openURL(url); };
  const inWallet = onboardingStep === 0 && !!address;
  const hcView = humanCheck.humanCheckView({ status: humanStatus, gate: humanGate, network, inWallet });
  const onBetaCode = async () => {
    // From the wallet: the beta-code box right there (Wallet tab). At first launch:
    // carry on with setup — the same box comes right after the seal (step 4).
    if (hcView.beta && hcView.beta.action === 'focus-wallet-code') focusWalletCodeRef.current = true;
    if (aboutInline) await closeAboutScreen(); else setMainTab('wallet');
  };
  const humanCard = (
    <HumanCheckCard
      view={hcView}
      busy={humanBusy}
      onVerify={verifyWithPassport}
      onBetaCode={onBetaCode}
      onRecheck={checkHumanStatus}
    />
  );
  // Sticky tap-to-jump chips → one per card (the y comes from each card's onLayout).
  const ABOUT_CHIPS = [
    ['human', '🛂 Human check'], ['what', 'What is this?'], ['who', 'Who made this?'],
    ['safe', 'Is it safe?'], ['better', 'Builds it better?'], ['trust', 'Why trust it?'],
  ];
  const markY = (key) => (e) => { aboutY.current[key] = e.nativeEvent.layout.y; };
  const jumpTo = (key) => {
    if (key === 'human' && !aboutInline) { setMainTab('human'); return; }   // its own tab in the wallet
    const y = aboutY.current[key];
    if (Number.isFinite(y) && aboutScrollRef.current) aboutScrollRef.current.scrollTo({ y: Math.max(0, y - aboutChipsH.current - 6), animated: true });
  };
  const aboutScroll = (
        <ScrollView ref={aboutScrollRef} stickyHeaderIndices={[1]} contentContainerStyle={[s.onboardScroll, { paddingBottom: 40 }]}>

          {/* Header — plain logo, no clock/ticks */}
          <View style={{ alignItems: 'center', paddingTop: 24, paddingBottom: 8 }}>
            <Image source={require('./assets/logo.png')} style={{ width: 62, height: 62, resizeMode: 'contain' }} />
            <Text style={[s.onboardTitle, { marginTop: 10, fontSize: 22 }]}>MONEY</Text>
            <Text style={[s.onboardSub, { color: '#9A7B4A', fontSize: 13 }]}>The Honest Version</Text>
          </View>

          {/* Sticky jump-chips (child index 1 = stickyHeaderIndices) */}
          <View style={s.chipBar} onLayout={(e) => { aboutChipsH.current = e.nativeEvent.layout.height; }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 10 }}>
              {ABOUT_CHIPS.map(([key, label]) => (
                <TouchableOpacity key={key} onPress={() => jumpTo(key)} activeOpacity={0.75} style={[s.chip, key === 'human' && s.chipHuman]}>
                  <Text style={[s.chipText, key === 'human' && { color: '#F5E6C8' }]}>{label}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>

          <GoldDivider width={width - 40} opacity={0.5} />

          {/* ── 🛂 Prove you're human — inline on the first-launch About; in the wallet it is the Human tab ── */}
          {aboutInline && (
            <View onLayout={markY('human')} style={{ width: '100%' }}>
              {humanCard}
            </View>
          )}

          {/* ── Tile 1: What is this? ── */}
          <View onLayout={markY('what')} style={{ width: '100%' }}>
          <WobbleTile delay={0}>
            <View style={[s.onboardCard, glassOnboardCard, { alignItems: 'center', marginTop: 18 }]}>
              <ClayWhatIsThis size={130} />
              <Text style={[s.onboardCardTitle, { marginTop: 12, fontSize: 15 }]}>What is this?</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', marginTop: 6 }}>
                <Text style={[s.onboardBody, { textAlign: 'center', lineHeight: 20 }]}>
                  {'Every verified human will get 1,000,000 '}
                </Text>
                <MoneySymbol size={14} color="#D4AF37" style={{ marginTop: 2 }} />
                <Text style={[s.onboardBody, { textAlign: 'center', lineHeight: 20 }]}>
                  {' MONEY. During testing, joining needs a beta code; the passport check is coming.'}
                </Text>
              </View>
            </View>
          </WobbleTile>
          </View>

          {/* ── Tile 2: Who made this? ── */}
          <View onLayout={markY('who')} style={{ width: '100%' }}>
          <WobbleTile delay={400}>
            <View style={[s.onboardCard, glassOnboardCard, { alignItems: 'center', marginTop: 18 }]}>
              <ClayWhoMadeThis size={130} />
              <Text style={[s.onboardCardTitle, { marginTop: 12, fontSize: 15 }]}>Who made this?</Text>
              <Text style={[s.onboardBody, { textAlign: 'center', marginTop: 6, lineHeight: 20 }]}>
                {'One person built the first version — Luca Urbani. An average dude wearing a hoodie and joggings. He was tired of the scams, the ads and the lies.'}
              </Text>
              <Text style={[s.onboardBody, { textAlign: 'center', marginTop: 8, lineHeight: 20 }]}>
                {'During testing the founder runs several test wallets — every one is listed in the founder statement. Before public launch he holds one share, like everyone else.'}
              </Text>
              <TouchableOpacity style={{ marginTop: 10 }} onPress={() => openLink('https://github.com/Fokerfeit/Money#founder-statement')}>
                <Text style={{ color: '#D4AF37', fontSize: 13, letterSpacing: 0.5 }}>Founder statement →</Text>
              </TouchableOpacity>
              <TouchableOpacity style={{ marginTop: 10 }} onPress={() => openLink('https://m.facebook.com/Luca.Urbani007/')}>
                <Text style={{ color: '#D4AF37', fontSize: 13, letterSpacing: 0.5 }}>Meet Luca →</Text>
              </TouchableOpacity>
            </View>
          </WobbleTile>
          </View>

          {/* ── Tile 3: Is it safe? ── */}
          <View onLayout={markY('safe')} style={{ width: '100%' }}>
          <WobbleTile delay={800}>
            <View style={[s.onboardCard, glassOnboardCard, { alignItems: 'center', marginTop: 18 }]}>
              <ClayIsItSafe size={130} />
              <Text style={[s.onboardCardTitle, { marginTop: 12, fontSize: 15 }]}>Is it safe?</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', marginTop: 6 }}>
                <Text style={[s.onboardBody, { textAlign: 'center', lineHeight: 20 }]}>{'Right now your '}</Text>
                <MoneySymbol size={14} color="#D4AF37" style={{ marginTop: 3 }} />
                <Text style={[s.onboardBody, { textAlign: 'center', lineHeight: 20 }]}>{' lives on one computer in Germany — the initial node. That\'s the honest truth. The dream is for it to live on your phone, so no single person, company, or government can touch it. You can run the node yourself — the code is open source — but joining the network needs an invite during testing.'}</Text>
              </View>
              <TouchableOpacity style={{ marginTop: 10 }} onPress={() => openLink('https://github.com/Fokerfeit/Money')}>
                <Text style={{ color: '#D4AF37', fontSize: 13, letterSpacing: 0.5 }}>See the code →</Text>
              </TouchableOpacity>
            </View>
          </WobbleTile>
          </View>

          {/* ── Tile 4: What if someone builds it better? ── */}
          <View onLayout={markY('better')} style={{ width: '100%' }}>
          <WobbleTile delay={1200}>
            <View style={[s.onboardCard, glassOnboardCard, { alignItems: 'center', marginTop: 18 }]}>
              <ClayBuildItBetter size={130} />
              <Text style={[s.onboardCardTitle, { marginTop: 12, fontSize: 15 }]}>What if someone builds it better?</Text>
              <Text style={[s.onboardBody, { textAlign: 'center', marginTop: 6, lineHeight: 20 }]}>
                {'Good. This idea doesn\'t belong to anyone. If someone can make this fairer, safer, or more useful for people — they should. You\'re not joining someone\'s project. You\'re part of something that belongs to everyone.'}
              </Text>
            </View>
          </WobbleTile>
          </View>

          {/* ── Tile 5: Why should I trust it? ── */}
          <View onLayout={markY('trust')} style={{ width: '100%' }}>
          <WobbleTile delay={1600}>
            <View style={[s.onboardCard, glassOnboardCard, { alignItems: 'center', marginTop: 18 }]}>
              <ClayWhyTrust size={130} />
              <Text style={[s.onboardCardTitle, { marginTop: 12, fontSize: 15 }]}>Why should I trust it?</Text>
              <Text style={[s.onboardBody, { textAlign: 'center', marginTop: 6, lineHeight: 20 }]}>
                {'You shouldn\'t trust it because someone told you to. Read how it works. Ask questions. If you find something wrong — say so. That\'s how it gets better.'}
              </Text>
            </View>
          </WobbleTile>
          </View>

          <GoldDivider width={280} opacity={0.3} style={{ marginTop: 24 }} />

          {/* CTA */}
          <TouchableOpacity
            style={[s.btnGold, glassButton, { marginTop: 28, marginHorizontal: 24 }]}
            onPress={aboutInline ? closeAboutScreen : () => setMainTab('wallet')}
          >
            <Text style={s.btnText}>{aboutInline ? "I UNDERSTAND — LET'S GO →" : 'BACK TO WALLET →'}</Text>
          </TouchableOpacity>

          <Text style={{ color: '#5A3D1A', fontSize: 11, textAlign: 'center', marginTop: 14, letterSpacing: 0.3 }}>
            You can always find this page again in the About tab.
          </Text>

        </ScrollView>
  );

  // First-launch About (before any wallet). Not routed while the lock screen is due.
  if (route === 'about-first') {
    return (
      // Pinned glass domain strip (as on the wallet) instead of the floating one,
      // so the sticky jump-chips park right under it instead of beneath its text.
      <ScreenWrapper domainBar={false}>
      <SafeAreaView style={s.root}>
        <DomainStrip />
        {aboutScroll}
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ── Step 99: Seal Lock ───────────────────────────────────────────────
  if (onboardingStep === 99) {
    // ── Phase: biometric ─────────────────────────────────────────────
    if (reAuthPhase !== 'pin') {
      // Unlock method (item 2): 'device' = phone lock only (default), 'passcode' = app
      // passcode only, 'either' = both offered. No "Back" here on purpose: there is
      // nothing behind a lock screen — the ways out are the unlock methods and Restore.
      const showPhone = unlockMode !== 'passcode';
      const showPass  = unlockMode !== 'device';
      return (
        <SafeAreaView style={s.root}>
          <KeyboardSafe contentContainerStyle={{ flexGrow: 1 }}>
          <View style={s.fullCenter}>
            <View style={{ alignItems: 'center', marginBottom: 32 }}>
              <PulseRing size={110} color="#D4AF37" delay={0} />
              <PulseRing size={110} color="#D4AF37" delay={900} />
              <View style={{ width: 110, height: 110, borderRadius: 55, backgroundColor: 'rgba(30,14,4,0.9)', borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)', alignItems: 'center', justifyContent: 'center' }}>
                {showPhone ? <AuthIcon size={52} color="#D4AF37" /> : <LockIcon size={52} color="#D4AF37" />}
              </View>
            </View>
            <Text style={s.reAuthTitle}>SEAL LOCK</Text>
            <Text style={[s.reAuthSub, { marginBottom: showPhone ? 6 : 24 }]}>{showPhone ? `Unlock with your ${authLabel.toLowerCase()}` : 'Unlock with your app passcode'}</Text>
            {showPhone ? <Text style={[s.reAuthSub, { fontSize: 12, marginBottom: 26, paddingHorizontal: 28 }]}>{authHint}</Text> : null}
            {reAuthError ? (
              <View style={{ backgroundColor: 'rgba(239,68,68,0.12)', borderRadius: 10, padding: 14, marginHorizontal: 32, marginBottom: 20, borderWidth: 1, borderColor: 'rgba(239,68,68,0.3)' }}>
                <Text style={{ color: '#ef4444', fontSize: 13, textAlign: 'center', lineHeight: 18 }}>{reAuthError}</Text>
              </View>
            ) : null}
            {showPhone ? (
              <>
                <TouchableOpacity style={[s.btnGold, glassButton, { paddingHorizontal: 40 }]} onPress={runBiometricReAuth}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <AuthIcon size={20} color="#160B00" />
                    <Text style={s.btnText}>UNLOCK WITH {authLabel}</Text>
                  </View>
                </TouchableOpacity>
                {isDeviceCredentialAvailable ? (
                  <TouchableOpacity style={{ marginTop: 14, paddingVertical: 6 }} onPress={reAuthWithPhoneCredential}>
                    <Text style={s.altAuthLink}>Use phone PIN / pattern instead</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            ) : null}
            {showPass ? (
              <View style={{ width: '100%', paddingHorizontal: 32, marginTop: showPhone ? 24 : 0 }}>
                {showPhone ? <Text style={[s.reAuthSub, { fontSize: 12, marginBottom: 8 }]}>— or your app passcode —</Text> : null}
                <TextInput
                  value={passcodeInput}
                  onChangeText={(t) => setPasscodeInput(t.replace(/[^0-9]/g, ''))}
                  placeholder="App passcode"
                  placeholderTextColor="#5A3D1A"
                  keyboardType="number-pad"
                  secureTextEntry
                  maxLength={12}
                  style={s.passcodeInput}
                />
                {passcodeMsg ? <Text style={s.passcodeMsg}>{passcodeMsg}</Text> : null}
                <TouchableOpacity
                  disabled={passcodeInput.length < 6}
                  style={[s.btnGold, glassButton, { marginTop: 12, opacity: passcodeInput.length < 6 ? 0.5 : 1 }]}
                  onPress={() => tryPasscode(afterPhoneUnlock)}>
                  <Text style={s.btnText}>UNLOCK WITH APP PASSCODE</Text>
                </TouchableOpacity>
                <Text style={[s.reAuthSub, { fontSize: 12, marginTop: 14 }]}>Forgot your passcode? Your 24 words are the only way back in.</Text>
              </View>
            ) : null}
            <NavRow onRestore={() => openRestore(99)} />
          </View>
          </KeyboardSafe>
        </SafeAreaView>
      );
    }

    // ── Phase: TOTP (2FA — second factor) ───────────────────────────
    return (
      <SafeAreaView style={s.root}>
        <KeyboardSafe contentContainerStyle={[s.onboardScroll, { flexGrow: 1, justifyContent: 'center' }]}>
          <View style={s.onboardCenter}>
            <View style={{ alignItems: 'center', marginBottom: 24 }}>
              <PulseRing size={80} color="#D4AF37" delay={0} />
              <View style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: 'rgba(30,14,4,0.9)', borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)', alignItems: 'center', justifyContent: 'center' }}>
                <LockIcon size={38} color="#D4AF37" />
              </View>
            </View>
            <Text style={s.reAuthTitle}>AUTHENTICATOR</Text>
            <Text style={[s.reAuthSub, { marginBottom: 24 }]}>Step 2 of 2 — Open your authenticator app</Text>

            <PinBoxRow value={totpEntryCode} onChange={setTotpEntryCode} inputRef={pinEntryRef} />

            {totpEntryError ? (
              <Text style={{ color: '#ef4444', fontSize: 13, marginTop: 10, textAlign: 'center' }}>
                {totpEntryError}
              </Text>
            ) : null}

            {totpEntryCode.length === 6 && (
              <TouchableOpacity
                style={[s.btnGold, glassButton, { marginTop: 28, paddingHorizontal: 40 }]}
                onPress={submitTotp2FA}
              >
                <Text style={s.btnText}>CONFIRM →</Text>
              </TouchableOpacity>
            )}

            {/* Recovery — lost access to authenticator app */}
            <TouchableOpacity style={{ marginTop: 22, paddingVertical: 8 }} onPress={startTotpReset}>
              <Text style={{ color: '#9A7B4A', fontSize: 13, textAlign: 'center', letterSpacing: 0.5 }}>
                Lost access to your authenticator app?
              </Text>
            </TouchableOpacity>
            {/* Back returns to the first lock step — it never skips a lock (item 3) */}
            <NavRow onBack={() => setReAuthPhase('biometric')} onRestore={() => openRestore(99)} />
          </View>
        </KeyboardSafe>
      </SafeAreaView>
    );
  }

  // ── Step 12: The Oath — first screen after the on-device keypair exists ──
  if (onboardingStep === 12) {
    const TERMS = [
      'Confirm it is you with your phone lock (fingerprint, face or PIN) — nothing biometric leaves your phone',
      'Swear: one seal per human — any forgery voids your MONEY',
    ];
    const allChecked = termChecks.every(Boolean);
    return (
      <ScreenWrapper domainBar={false}>
      <SafeAreaView style={s.root}>
        {/* pinned above the scroll (same fix as the wallet / About) — the floating label used to sit over "THE OATH" */}
        <DomainStrip />
        <ScrollView contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>

            <View style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'center' }}>
              <PulseRing size={80} color="#D4AF37" delay={0} />
              <PulseRing size={80} color="#D4AF37" delay={900} />
              <SealMedallion size={80} />
            </View>
            <Text style={s.onboardTitle}>Forge Your Seal</Text>
            <Text style={s.onboardSub}>Your body is your key.</Text>

            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>THE FORGING RITUAL</Text>
              {hasFingerprint
                ? <Text style={s.onboardBody}>① Fingerprint seal</Text>
                : <Text style={s.onboardBody}>① {authLabel} confirmation</Text>}
              <Text style={s.onboardBody}>② Enter your beta code</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', marginBottom: 4 }}>
                <Text style={s.onboardBody}>③ IGNITION — </Text>
                <MoneySymbol size={14} color="#B8956A" style={{ marginHorizontal: 3 }} />
                <Text style={s.onboardBody}>1,000,000 released 🔥</Text>
              </View>
            </View>

            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>THE OATH</Text>
              <View style={{ marginBottom: 12 }}>
                <Text style={{ color: '#7A5C3A', fontSize: 12 }}>Your keys never leave your phone.</Text>
                <Text style={{ color: '#7A5C3A', fontSize: 12, marginTop: 6 }}>Press each tablet to swear:</Text>
              </View>
              {TERMS.map((term, i) => (
                <TouchableOpacity
                  key={i}
                  style={s.termRow}
                  onPress={() => setTermChecks(prev => { const n = [...prev]; n[i] = !n[i]; return n; })}
                >
                  <TermBox checked={termChecks[i]} />
                  {i === TERMS.length - 1 ? (
                    // One plain <Text>: the logo is an inline element and MONEY a nested <Text>, so the
                    // whole sentence wraps like normal text (no row / flex tricks — those cut it off on Android).
                    <Text style={s.termText}>
                      {term.replace(/ MONEY$/, ' ')}
                      <MoneySymbol size={13} color="#D4AF37" />
                      <Text style={s.termBrand}>{' MONEY'}</Text>
                    </Text>
                  ) : (
                    <Text style={s.termText}>{term}</Text>
                  )}
                </TouchableOpacity>
              ))}
            </View>

            <AnimatedPress
              style={[s.btnGold, glassButton, { marginTop: 8 }, !allChecked && s.btnDisabled]}
              disabled={!allChecked}
              onPress={() => setOnboardingStep(hasFingerprint ? 3 : 35)}
            >
              <Text style={s.btnText}>{allChecked ? 'BEGIN THE FORGING →' : 'SWEAR ALL OATHS TO CONTINUE'}</Text>
            </AnimatedPress>

            {/* Lost-phone recovery: restore an existing wallet from its recovery key */}
            <TouchableOpacity
              style={{ marginTop: 18, paddingVertical: 8 }}
              onPress={() => openRestore(12)}
            >
              <Text style={{ color: '#9A7B4A', fontSize: 13, textAlign: 'center', letterSpacing: 0.5 }}>
                Already have a wallet? Restore it →
              </Text>
            </TouchableOpacity>

          </View>
        </ScrollView>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ── Step 2 (Face Inscription) removed — face scan eliminated from onboarding

  // ── Step 25 (Liveness) removed — voice liveness deleted. Face pose ritual
  //    + body seal now cover liveness. Kept the step number reserved so any
  //    stale navigation simply falls through to the body seal below.

  // ── Step 3: Left Thumb ────────────────────────────────────────────────
  if (onboardingStep === 3) {
    return (
      <SafeAreaView style={s.root}>
        <ScrollView contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>
            <View style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'center' }}><SealMedallion size={80} /></View>
            <Text style={s.onboardTitle}>Forge Your Seal</Text>
            <Text style={s.onboardSub}>Seal your identity with your {authLabel.toLowerCase()}.</Text>
            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>BODY SEAL</Text>
              <Text style={s.onboardBody}>Confirm with your {authLabel.toLowerCase()} to bind your seal.{'\n\n'}{authHint}</Text>
            </View>
            <View style={{ marginVertical: 20 }}><AuthIcon size={52} color="#D4AF37" /></View>
            <TouchableOpacity style={[s.btnGold, glassButton]} onPress={testLeftThumb}>
              <View style={{ flexDirection:'row', alignItems:'center', gap: 8 }}>
                <AuthIcon size={18} color="#160B00" />
                <Text style={s.btnText}>SEAL WITH {authLabel}</Text>
              </View>
            </TouchableOpacity>
            {isDeviceCredentialAvailable ? (
              <TouchableOpacity style={{ marginTop: 14, paddingVertical: 6 }} onPress={() => sealWithPhoneCredential(3)}>
                <Text style={s.altAuthLink}>Use phone PIN / pattern instead</Text>
              </TouchableOpacity>
            ) : null}
            <NavRow onBack={() => setOnboardingStep(12)} onRestore={() => openRestore(3)} />
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ── Step 3.2 (Second fingerprint) removed

  // ── Step 3.5: PIN ─────────────────────────────────────────────────────
  if (onboardingStep === 35) {
    return (
      <SafeAreaView style={s.root}>
        <ScrollView contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>
            <View style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'center' }}><SealMedallion size={80} /></View>
            <Text style={s.onboardTitle}>Seal Set</Text>
            <Text style={s.onboardSub}>Confirm your identity with your {authLabel.toLowerCase()}.</Text>
            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>{authLabel} SEAL</Text>
              <Text style={s.onboardBody}>Your phone lock now guards your wallet.{'\n\n'}{authHint}</Text>
            </View>
            <TouchableOpacity style={[s.btnGold, glassButton]} onPress={testPin}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <AuthIcon size={18} color="#160B00" />
                <Text style={s.btnText}>SEAL WITH {authLabel}</Text>
              </View>
            </TouchableOpacity>
            {isDeviceCredentialAvailable ? (
              <TouchableOpacity style={{ marginTop: 14, paddingVertical: 6 }} onPress={() => sealWithPhoneCredential(35)}>
                <Text style={s.altAuthLink}>Use phone PIN / pattern instead</Text>
              </TouchableOpacity>
            ) : null}
            <NavRow onBack={() => setOnboardingStep(12)} onRestore={() => openRestore(35)} />
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ── Step 36: 2FA — Create MONEY PIN ─────────────────────────────────
  if (onboardingStep === 36) {
    const userEmail = googleUser?.email || '';
    const otpauthUrl = totpSecret
      ? `otpauth://totp/MONEY:${encodeURIComponent(userEmail || 'user')}?secret=${totpSecret}&issuer=MONEY`
      : '';

    return (
      <ScreenWrapper>
      <SafeAreaView style={s.root}>
        <KeyboardSafe contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>

            <View style={{ marginBottom: 16, alignItems:'center', justifyContent:'center' }}>
              <PulseRing size={80} color="#D4AF37" delay={0} />
              <View style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: 'rgba(30,14,4,0.9)', borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)', alignItems: 'center', justifyContent: 'center' }}>
                <LockIcon size={38} color="#D4AF37" />
              </View>
            </View>

            <Text style={s.onboardTitle}>Link Your Authenticator</Text>
            <Text style={s.onboardSub}>Scan with Google Authenticator, Microsoft Authenticator, or Authy</Text>

            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>2FA — SECOND FACTOR</Text>
              <Text style={s.onboardBody}>
                Your authenticator app generates a new 6-digit code every 30 seconds. It is the second lock on your wallet — required every time the app relocks.{'\n\n'}
                The secret never leaves your device. Nobody can read it.
              </Text>
            </View>

            {/* QR code */}
            {totpSecret ? (
              <View style={{ backgroundColor: '#fff', padding: 16, borderRadius: 12, marginVertical: 16 }}>
                <QRCode value={otpauthUrl} size={200} />
              </View>
            ) : null}

            {/* Manual key fallback */}
            <Text style={{ color: '#9A7B4A', fontSize: 11, textAlign: 'center', marginBottom: 16, letterSpacing: 0.5 }}>
              Can't scan? Manual key:{'\n'}{totpSecret}
            </Text>

            {/* Verification — enter first code to confirm it's linked */}
            <Text style={{ color: '#D4AF37', fontSize: 13, marginBottom: 8, textAlign: 'center', letterSpacing: 0.5 }}>
              ENTER THE 6-DIGIT CODE TO CONFIRM
            </Text>
            <PinBoxRow value={totpSetupCode} onChange={setTotpSetupCode} inputRef={pinSetupRef1} />

            {totpSetupError ? (
              <Text style={{ color: '#ef4444', fontSize: 13, marginTop: 8, textAlign: 'center' }}>
                {totpSetupError}
              </Text>
            ) : null}

            {totpSetupCode.length === 6 && (
              <TouchableOpacity
                style={[s.btnGold, glassButton, { marginTop: 24 }]}
                onPress={confirmTotpSetup}
              >
                <Text style={s.btnText}>LOCK IN 2FA 🔐</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              style={{ marginTop: 16 }}
              onPress={() => {
                const secret = authenticator.generateSecret();
                setTotpSecret(secret);
                setTotpSetupCode('');
                setTotpSetupError('');
              }}
            >
              <Text style={{ color: '#5A3D1A', fontSize: 13, textAlign: 'center' }}>↺ Generate new QR code</Text>
            </TouchableOpacity>
            <NavRow onBack={() => { const back = pinSetupReturnTo.current !== null ? 99 : 12; pinSetupReturnTo.current = null; setOnboardingStep(back); }} />

          </View>
        </KeyboardSafe>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ── Step 4: Seal Complete → Formation begins ──────────────────────────
  if (onboardingStep === 4) {
    return (
      <ScreenWrapper domainBar={false}>
      <SafeAreaView style={s.root}>
        {/* pinned above the scroll (same fix as the wallet / About / Oath) — the floating label used to sit over the green check */}
        <DomainStrip />
        {/* KeyboardSafe (items 6 + 8): this screen was a fixed, NON-scrollable View — on a
            small phone the IGNITE button sat under the nav bar and the keyboard hid the code. */}
        <KeyboardSafe contentContainerStyle={{ flexGrow: 1 }}>
        <View style={s.fullCenter}>
          <View style={{ marginBottom: 16, alignItems:'center', justifyContent:'center' }}>
            <PulseRing size={80} color="#7DB87A" delay={0} />
            <CheckSeal size={80} />
          </View>
          <Text style={s.onboardTitle}>Seal Forged</Text>
          <Text style={s.onboardSub}>Phone lock ✅</Text>
          <View style={[s.onboardCard, glassOnboardCard]}>
            <Text style={s.onboardCardTitle}>YOUR STAR IS READY</Text>
            <Text style={[s.onboardBody, { marginBottom: 10 }]}>Your seal is forged.</Text>
            <View style={{ flexDirection:'row', alignItems:'flex-start', marginBottom:10 }}>
              <MoneySymbol size={13} color="#B8956A" style={{ marginRight:4, marginTop:2 }} />
              <Text style={[s.onboardBody, { flex:1 }]}>1,000,000 is waiting in the Common Treasury.</Text>
            </View>
            <Text style={s.onboardBody}>Enter your beta code, then press IGNITE to claim your founding share.</Text>
          </View>

          {/* Network picker (beta): TESTNET pre-selected on entry (see the step-4
              effect). Tapping actually switches the active network, so the IGNITE
              POST below always goes to the network named in the label. */}
          <View style={{ width: '100%', marginBottom: 14, paddingHorizontal: 24 }}>
            <Text style={{ color: '#9A7B4A', fontSize: 11, letterSpacing: 3, textAlign: 'center', marginBottom: 8 }}>
              ✦ NETWORK
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, opacity: switchingNet ? 0.5 : 1 }}>
              <TouchableOpacity
                disabled={switchingNet}
                onPress={() => chooseNetwork('testnet')}
                style={{ flex: 1, paddingVertical: 12, borderRadius: 12, borderWidth: 1,
                  borderColor: network === 'testnet' ? '#C4703A' : 'rgba(212,175,55,0.25)',
                  backgroundColor: network === 'testnet' ? 'rgba(196,112,58,0.18)' : 'rgba(28,17,4,0.5)' }}>
                <Text style={{ textAlign: 'center', fontSize: 14, fontWeight: 'bold',
                  color: network === 'testnet' ? '#EBC39B' : '#7A5C3A' }}>🧪 TESTNET</Text>
              </TouchableOpacity>
              <TouchableOpacity
                disabled={switchingNet}
                onPress={() => chooseNetwork('mainnet')}
                style={{ flex: 1, paddingVertical: 12, borderRadius: 12, borderWidth: 1,
                  borderColor: network === 'mainnet' ? '#7DB87A' : 'rgba(212,175,55,0.25)',
                  backgroundColor: network === 'mainnet' ? 'rgba(125,184,122,0.18)' : 'rgba(28,17,4,0.5)' }}>
                <Text style={{ textAlign: 'center', fontSize: 14, fontWeight: 'bold',
                  color: network === 'mainnet' ? '#CDE9CB' : '#7A5C3A' }}>🌐 MAINNET</Text>
              </TouchableOpacity>
            </View>
            <Text style={{ textAlign: 'center', marginTop: 10, fontSize: 13, fontWeight: 'bold',
              color: switchingNet ? '#9A7B4A' : (network === 'testnet' ? '#C4703A' : '#7DB87A') }}>
              {switchingNet ? 'Switching network…' : `Igniting on ${network === 'testnet' ? '🧪 TESTNET' : '🌐 MAINNET'}`}
            </Text>
          </View>

          {/* Invite (ignition) code — the server's one-per-human faucet gate */}
          <View style={{ width: '100%', marginBottom: 14, paddingHorizontal: 24 }}>
            <Text style={{ color: '#9A7B4A', fontSize: 11, letterSpacing: 3, textAlign: 'center', marginBottom: 8 }}>
              ✦ BETA CODE
            </Text>
            <TextInput
              value={ignitionCode}
              onChangeText={setIgnitionCode}
              placeholder="enter your beta code"
              placeholderTextColor="#5A3D1A"
              autoCapitalize="characters"
              autoCorrect={false}
              style={{
                backgroundColor: 'rgba(28,17,4,0.6)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)',
                borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, color: '#F1E2C0',
                fontSize: 15, letterSpacing: 2, textAlign: 'center',
              }}
            />
          </View>

          <AnimatedPress
            disabled={switchingNet}
            style={[s.btnGold, glassButton, switchingNet && { opacity: 0.5 }]}
            onPress={() => { if (switchingNet) return; completeBioKeySetup(); }}>
            <View style={{ flexDirection:'row', alignItems:'center', justifyContent:'center', gap: 6 }}>
              <FlameIcon size={18} color="#1A0A00" />
              <Text style={s.btnText}>IGNITE — CLAIM </Text>
              <MoneySymbol size={14} color="#1A0A00" />
              <Text style={s.btnText}> 1,000,000</Text>
            </View>
          </AnimatedPress>
          {/* Ways out (item 3): nothing sealed is lost — the wallet stays, IGNITE has not run */}
          <NavRow onBack={() => setOnboardingStep(sealFromRef.current ?? (hasFingerprint ? 3 : 35))} onRestore={() => openRestore(4)} />
        </View>
        </KeyboardSafe>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // Step 5 (formation / 4-suns / KYC screen) removed — sovereignty ignites on step 4.

  // ── Step 6: IGNITION ──────────────────────────────────────────────────
  if (onboardingStep === 6) {
    const reward = calcReward(userCount);
    return (
      <ScreenWrapper>
      <SafeAreaView style={[s.root, { backgroundColor: '#0f0600' }]}>
        <View style={s.fullCenter}>
          <Animated.View style={{ opacity: igOpacity, transform: [{ scale: igScale }], alignItems: 'center' }}>
            <View style={{ marginBottom: 20, alignItems:'center', justifyContent:'center' }}>
              <PulseRing size={120} color="#D4AF37" delay={0}   />
              <PulseRing size={120} color="#E05020" delay={600} />
              <PulseRing size={120} color="#D4AF37" delay={1200}/>
              <IgnitionBurst size={120} />
            </View>

            <Text style={s.ignitionTitle}>IGNITION</Text>
            <Text style={s.ignitionSub}>Your star is born.</Text>

            <View style={[s.onboardCard, { borderColor: '#D4AF37' }]}>
              <Text style={[s.onboardCardTitle, { textAlign: 'center' }]}>WELCOME, FOUNDING MEMBER</Text>
              <Text style={s.ignitionAmount}>{fmt(reward)}</Text>
              <Text style={s.ignitionCoin}>MONEY</Text>
              <Text style={s.ignitionMsg}>
                You are one of the founding stars of the Swarm.{'\n'}
                No bank gave you this. The Swarm did.{'\n'}
                Money. For Everyone. Forever.
              </Text>
            </View>

            <TouchableOpacity
              style={[s.btnIgnite, glassButton]}
              onPress={() => { isIgnitedRef.current = true; setOnboardingStep(0); }}
            >
              <Text style={s.btnIgniteText}>ENTER THE SWARM →</Text>
            </TouchableOpacity>
          </Animated.View>
        </View>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ── Wallet backup / restore (key recovery) ───────────────────────────
  // The 32-byte seed IS the wallet: ed25519 secretKey = seed(32) ‖ publicKey(32),
  // so seed = secretKey[:32]. Rebuilding from that seed reproduces the EXACT same
  // keypair + address (proven). We surface the seed two ways that encode the SAME
  // 32-byte seed: a 24-word BIP39 phrase (primary — easiest to write down) and the
  // raw hex key (fallback). The words use BIP39's ENTROPY path (not PBKDF2), so
  // either one restores the identical wallet. No third party, no server.
  const recoverySeedHex  = () => (secKeyRef.current || '').substring(0, 64).toUpperCase();
  const recoveryMnemonic = () => {
    try { return entropyToMnemonic(fromHex((secKeyRef.current || '').substring(0, 64)), bip39Words); }
    catch { return ''; }
  };
  const groupHex = (h) => (h.match(/.{1,4}/g) || []).join(' ');

  // Check a typed recovery phrase OR raw key and reconstruct the keypair (preview only).
  // Accepts a 24-word BIP39 phrase (preferred) or the 64-char hex key (fallback).
  const previewRestore = () => {
    const raw = (seedInput || '').trim();
    const words = raw.toLowerCase().split(/\s+/).filter(Boolean);
    let seedHex = null;
    if (words.length >= 12) {
      // 24-word recovery phrase — BIP39 entropy path (NOT pbkdf2)
      const phrase = words.join(' ');
      if (!validateMnemonic(phrase, bip39Words)) {
        Alert.alert('Check your recovery phrase', 'That phrase is not valid — a word may be misspelled or out of order. It should be 24 words from the recovery list. Check and try again.');
        return;
      }
      try { seedHex = toHex(mnemonicToEntropy(phrase, bip39Words)); }
      catch { Alert.alert('Invalid phrase', 'Could not read that recovery phrase.'); return; }
    } else {
      // raw hex recovery key (fallback)
      const h = raw.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
      if (h.length !== 64) {
        Alert.alert('Check your recovery', 'Enter EITHER your 24-word phrase OR your 64-character recovery key. Spaces are ignored.');
        return;
      }
      seedHex = h;
    }
    try {
      const kp = nacl.sign.keyPair.fromSeed(fromHex(seedHex));
      setRestorePreview({
        address:   'M_' + toHex(kp.publicKey).substring(0, 32).toUpperCase(),
        publicKey: toHex(kp.publicKey),
        secretKey: toHex(kp.secretKey),
      });
    } catch {
      Alert.alert('Invalid recovery', 'That could not be read. Double-check it and try again.');
    }
  };

  // ── Restore-guard helpers ────────────────────────────────────────────────
  const netLabel = (n) => (n === 'testnet' ? '🧪 TESTNET' : '🌐 MAINNET');
  // Ask a yes/no and resolve to the answer (Alert is callback-based).
  const confirmAsync = (title, message, confirmText = 'Continue') => new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: confirmText, onPress: () => resolve(true) },
    ], { cancelable: false });
  });
  // GET /balance/<addr> from a specific network URL. { ok:false } means unreachable
  // (never treated as "no funds"). balance is a number; >0 means the wallet HAS FUNDS
  // on that network. NOTE: a fully-spent wallet also reads 0 — so 0 means "no funds
  // found", never "never ignited".
  const fetchBalance = async (url, addr) => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(`${url}/balance/${addr}`, { signal: ctrl.signal });
      clearTimeout(timer);
      const j = await r.json();
      return { ok: true, balance: Math.max(0, Number(j.balance) || 0) };
    } catch { return { ok: false, balance: 0 }; }
  };

  // Confirm + apply: overwrite this device's wallet with the restored one — but
  // FIRST guard against (a) funds sitting on the other network and (b) silently
  // replacing a different wallet already in this network's slot.
  const applyRestore = async () => {
    if (!restorePreview) return;
    const kp = restorePreview;
    const addr = (kp.address || '').toUpperCase();
    let targetNet = network;
    const otherNet = network === 'mainnet' ? 'testnet' : 'mainnet';

    // (1) Probe BOTH networks for this address (honest: balance>0 = has funds).
    const [mainRes, testRes] = await Promise.all([
      fetchBalance(MAINNET_URL, addr),
      fetchBalance(TESTNET_URL, addr),
    ]);
    const byNet   = { mainnet: mainRes, testnet: testRes };
    const fundsHere  = byNet[network].ok  && byNet[network].balance  > 0;
    const fundsOther = byNet[otherNet].ok && byNet[otherNet].balance > 0;

    if (!mainRes.ok && !testRes.ok) {
      // Neither network reachable — say so, don't block restore forever.
      const go = await confirmAsync('Couldn’t reach the network',
        `Couldn’t reach either network to check this wallet’s balance. Restore on ${netLabel(network)} anyway?`, 'Restore anyway');
      if (!go) return;
    } else if (fundsOther && !fundsHere) {
      // Funds live on the OTHER network — offer to switch and restore there.
      const go = await confirmAsync('Funds are on the other network',
        `This wallet has funds on ${netLabel(otherNet)}, not on ${netLabel(network)}. Switch to ${netLabel(otherNet)} and restore there?`,
        `Switch to ${otherNet === 'testnet' ? 'testnet' : 'mainnet'}`);
      if (!go) return;                       // user declined restoring on the wrong network
      targetNet = otherNet;
    } else if (!fundsHere && !fundsOther) {
      // Honest wording: no funds found on either (new OR fully spent) — never "never ignited".
      const go = await confirmAsync('No funds found',
        `No funds found on either network for this wallet. It may be new or fully spent. Restore on ${netLabel(network)}?`, 'Restore');
      if (!go) return;
    }

    // (2) Overwrite guard — read the target slot BEFORE switching, so we compare
    // against the REAL stored wallet (not one auto-forged by a network switch).
    const existingRaw = await SecureStore.getItemAsync(walletKey(targetNet)).catch(() => null);
    if (existingRaw) {
      let existingAddr = '';
      try { existingAddr = (JSON.parse(existingRaw).address || '').toUpperCase(); } catch {}
      if (existingAddr && existingAddr !== addr) {
        const go = await confirmAsync('Replace this network’s wallet?',
          `This replaces the wallet ${existingAddr} on ${netLabel(targetNet)} on this phone — make sure you have its 24 words.`, 'Replace');
        if (!go) return;
      }
    }

    // (3) If we're restoring onto the other network, flip the active network with
    // the SAME primitives the toggle uses (setNetwork + state) — no forge, no
    // second storage scheme — then save the restored wallet into that slot.
    if (targetNet !== network) {
      await setNetwork(targetNet, AsyncStorage);
      setNetworkState(targetNet);
    }
    await saveWallet(targetNet, kp);   // restores into the chosen network's slot
    applyWalletToState(kp);
    // A restored wallet already exists on the ledger — mark this device sealed +
    // ignited so the user lands in the wallet now AND stays there on future
    // launches (re-auth then uses the device fingerprint/PIN, same as a normal seal).
    await SecureStore.setItemAsync('formation_ignited', '1').catch(() => {});
    await SecureStore.setItemAsync('biokey_v1', '1').catch(() => {});
    setBioKeyActive(true);
    isIgnitedRef.current = true;
    setSeedInput(''); setRestorePreview(null);
    await passcodeStore.resetForRestore();                      // forgotten app passcode → cleared, back to the phone lock
    unlockModeRef.current = 'device'; setUnlockMode('device');
    restoreReturnTo.current = null;
    Alert.alert('Wallet restored ✅', `This device now controls:\n\n${kp.address}\n\non ${netLabel(targetNet)}.\n\nYour balance will sync from the Clay Tablets.`);
    await sync();
    setOnboardingStep(0);
  };

  // ── Screen 50: BACK UP WALLET ─────────────────────────────────────────
  if (onboardingStep === 50) {
    const seedHex = recoverySeedHex();
    const mnemonic = recoveryMnemonic();
    const words = mnemonic ? mnemonic.split(' ') : [];
    return (
      <ScreenWrapper>
      <SafeAreaView style={s.root}>
        <ScrollView contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>
            <BackButton label="Back to wallet" onPress={() => setOnboardingStep(0)} />
            <Text style={s.onboardTitle}>Back Up Your Wallet</Text>
            <Text style={s.onboardSub}>Your 24-word recovery phrase restores this wallet.</Text>

            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>⚠️  READ THIS FIRST</Text>
              <Text style={s.onboardBody}>
                Write these 24 words down IN ORDER on paper and store them safely — or save them in a password manager.{'\n\n'}
                • Anyone with these words controls your wallet and your MONEY.{'\n'}
                • Never share them. Never type them into a website.{'\n'}
                • We cannot recover them for you. Lose them AND your phone, and your MONEY is gone forever.
              </Text>
            </View>

            {words.length === 24 ? (
              <View style={[s.onboardCard, glassOnboardCard]}>
                <Text style={s.onboardCardTitle}>YOUR 24-WORD RECOVERY PHRASE</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 8 }}>
                  {words.map((w, i) => (
                    <View key={i} style={{ width: '50%', flexDirection: 'row', paddingVertical: 5, paddingRight: 6 }}>
                      <Text style={{ color: '#7A5C3A', fontSize: 13, width: 26, textAlign: 'right', marginRight: 8 }}>{i + 1}.</Text>
                      <Text selectable style={{ color: '#F1E2C0', fontSize: 15, fontWeight: '600', letterSpacing: 0.5 }}>{w}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : (
              <View style={[s.onboardCard, glassOnboardCard]}>
                <Text style={s.onboardBody}>Couldn't render the phrase here — use the raw recovery key below instead. It restores the same wallet.</Text>
              </View>
            )}

            {/* Fallback: the raw hex key — encodes the SAME seed as the words */}
            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardCardTitle}>ADVANCED — RAW RECOVERY KEY (FALLBACK)</Text>
              <Text selectable style={{ color: '#B8956A', fontSize: 13, letterSpacing: 1.5, fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace', textAlign: 'center', lineHeight: 24, marginTop: 6 }}>
                {groupHex(seedHex)}
              </Text>
              <Text style={{ color: '#5A3D1A', fontSize: 11, textAlign: 'center', marginTop: 8 }}>
                Same wallet as the words above — either one restores it.
              </Text>
            </View>

            <Text style={{ color: '#9A7B4A', fontSize: 12, textAlign: 'center', marginBottom: 16 }}>
              Restores wallet:{'\n'}{addrRef.current}
            </Text>

            <AnimatedPress
              style={[s.btnGold, glassButton]}
              onPress={() => Share.share({ message: `MONEY wallet recovery (KEEP SECRET — anyone with this controls the wallet):\n\n24-WORD PHRASE:\n${mnemonic}\n\nRAW KEY (fallback, same wallet):\n${seedHex}\n\nWallet: ${addrRef.current}` })}
            >
              <Text style={s.btnText}>SAVE / EXPORT</Text>
            </AnimatedPress>

            <TouchableOpacity style={{ marginTop: 16, paddingVertical: 10 }} onPress={async () => { await passcodeStore.markBackupConfirmed().catch(() => {}); setOnboardingStep(0); }}>
              <Text style={{ color: '#888', textAlign: 'center' }}>✓ I have written down my 24 words — done</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ── Screen 51: RESTORE WALLET ─────────────────────────────────────────
  if (onboardingStep === 51) {
    return (
      <ScreenWrapper>
      <SafeAreaView style={s.root}>
        <KeyboardSafe contentContainerStyle={s.onboardScroll}>
          <View style={s.onboardCenter}>
            <BackButton label={restoreBackLabel(restoreBackTarget(restoreReturnTo.current, isIgnitedRef.current))} onPress={leaveRestore} />
            <Text style={s.onboardTitle}>Restore Your Wallet</Text>
            <Text style={s.onboardSub}>Enter your 24-word recovery phrase (or your raw recovery key).</Text>

            <View style={[s.onboardCard, glassOnboardCard]}>
              <Text style={s.onboardBody}>
                ⚠️  Restoring REPLACES the wallet on this phone with the one your recovery phrase controls. If this phone already holds MONEY, back it up first.
              </Text>
            </View>

            <TextInput
              style={{ width: '100%', backgroundColor: 'rgba(28,17,4,0.6)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)', borderRadius: 12, padding: 14, color: '#F1E2C0', fontSize: 14, letterSpacing: 1, minHeight: 96, textAlignVertical: 'top', fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace' }}
              placeholder="Paste your 24 words (or your 64-character recovery key)"
              placeholderTextColor="#5A3D1A"
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              value={seedInput}
              onChangeText={(t) => { setSeedInput(t); setRestorePreview(null); }}
            />

            {!restorePreview ? (
              <AnimatedPress style={[s.btnGold, glassButton, { marginTop: 16 }]} onPress={previewRestore}>
                <Text style={s.btnText}>CHECK KEY</Text>
              </AnimatedPress>
            ) : (
              <View style={{ width: '100%', marginTop: 16 }}>
                <Text style={{ color: '#7DB87A', textAlign: 'center', marginBottom: 12 }}>
                  This key restores wallet:{'\n'}{restorePreview.address}{'\n\n'}Confirm this is the wallet you want on this phone.
                </Text>
                <AnimatedPress style={[s.btnGold, glassButton]} onPress={applyRestore}>
                  <Text style={s.btnText}>RESTORE THIS WALLET</Text>
                </AnimatedPress>
              </View>
            )}

            <TouchableOpacity style={{ marginTop: 16, paddingVertical: 10 }} onPress={leaveRestore}>
              <Text style={{ color: '#888', textAlign: 'center' }}>← {restoreBackLabel(restoreBackTarget(restoreReturnTo.current, isIgnitedRef.current))}</Text>
            </TouchableOpacity>
          </View>
        </KeyboardSafe>
      </SafeAreaView>
      </ScreenWrapper>
    );
  }

  // ─────────────────────────────────────────────────────────────────────
  // ── MAIN APP ──────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────
  const reward    = calcReward(userCount);
  const isMillion = reward === 1_000_000;

  return (
    <ScreenWrapper domainBar={false}>
    <SafeAreaView style={s.root}>
      <GlowOrbs />

      {/* Transaction Seal Verification Modal — single real factor: biometric / PIN */}
      <Modal visible={txModalVisible} animationType="slide" statusBarTranslucent onRequestClose={cancelTxModal}>
        <BuildTag />
        <SafeAreaView style={[s.root, { backgroundColor: '#0a0500' }]}>
          <KeyboardSafe contentContainerStyle={{ flexGrow: 1 }}>
          <View style={s.fullCenter}>

            {/* Header */}
            <View style={[s.reAuthHeader, { marginBottom: 28 }]}>
              <Text style={s.reAuthIcon}>🔐</Text>
              <Text style={s.reAuthTitle}>SEAL VERIFICATION</Text>
              <Text style={s.reAuthSub}>{txModalLabel || 'Confirm with your seal'}</Text>
            </View>

            <View style={{ alignItems: 'center', marginBottom: 32 }}>
              <PulseRing size={100} color="#D4AF37" delay={0} />
              <View style={{ width: 100, height: 100, borderRadius: 50, backgroundColor: 'rgba(30,14,4,0.9)', borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)', alignItems: 'center', justifyContent: 'center' }}>
                <AuthIcon size={48} color="#D4AF37" />
              </View>
            </View>

            {unlockMode !== 'passcode' ? (
              <>
                <TouchableOpacity style={[s.btnGold, glassButton, { paddingHorizontal: 36 }]} onPress={runTxBiometric}>
                  <View style={{ flexDirection:'row', alignItems:'center', gap: 8 }}>
                    <AuthIcon size={18} color="#160B00" />
                    <Text style={s.btnText}>CONFIRM WITH {authLabel}</Text>
                  </View>
                </TouchableOpacity>
                {isDeviceCredentialAvailable ? (
                  <TouchableOpacity style={{ marginTop: 14, paddingVertical: 6 }} onPress={txWithPhoneCredential}>
                    <Text style={s.altAuthLink}>Use phone PIN / pattern instead</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            ) : null}
            {unlockMode !== 'device' ? (
              <View style={{ width: '100%', paddingHorizontal: 32, marginTop: unlockMode === 'either' ? 22 : 0 }}>
                {unlockMode === 'either' ? <Text style={[s.reAuthSub, { fontSize: 12, marginBottom: 8 }]}>— or your app passcode —</Text> : null}
                <TextInput value={passcodeInput} onChangeText={(t) => setPasscodeInput(t.replace(/[^0-9]/g, ''))} placeholder="App passcode" placeholderTextColor="#5A3D1A" keyboardType="number-pad" secureTextEntry maxLength={12} style={s.passcodeInput} />
                {passcodeMsg ? <Text style={s.passcodeMsg}>{passcodeMsg}</Text> : null}
                <TouchableOpacity disabled={passcodeInput.length < 6} style={[s.btnGold, glassButton, { marginTop: 12, opacity: passcodeInput.length < 6 ? 0.5 : 1 }]} onPress={() => tryPasscode(txConfirmed)}>
                  <Text style={s.btnText}>CONFIRM WITH APP PASSCODE</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            <TouchableOpacity style={s.btnSkip} onPress={cancelTxModal}>
              <Text style={s.btnSkipText}>Cancel trade</Text>
            </TouchableOpacity>
          </View>
          </KeyboardSafe>
        </SafeAreaView>
      </Modal>

      {/* ── Recipient QR scan ───────────────────────────────────────────── */}
      <Modal visible={recipientScanVisible} animationType="slide" statusBarTranslucent onRequestClose={cancelRecipientScan}>
        <BuildTag />
        <SafeAreaView style={[s.root, { backgroundColor: '#0a0500' }]}>
          <View style={s.cameraContainer}>

            {/* Header */}
            <View style={s.reAuthHeader}>
              <CameraIrisIcon size={28} color="#D4AF37" />
              <Text style={s.reAuthTitle}>SCAN RECIPIENT</Text>
              <Text style={s.reAuthSub}>Point at their seal QR code</Text>
            </View>

            {/* QR scanner (back camera) */}
            {cameraPermission?.granted ? (
              <View style={s.camera}>
                <CameraView
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={handleRecipientQrScanned}
                />
                <View style={s.qrOverlay}>
                  <View style={s.qrFrame}>
                    <View style={[s.qrCorner, s.qrTL]} />
                    <View style={[s.qrCorner, s.qrTR]} />
                    <View style={[s.qrCorner, s.qrBL]} />
                    <View style={[s.qrCorner, s.qrBR]} />
                  </View>
                  <Text style={s.qrHint}>Their seal mark fills in automatically</Text>
                </View>
              </View>
            ) : (
              <View style={[s.camera, s.cameraPlaceholder]}>
                <CameraIrisIcon size={60} />
                <Text style={{ color: '#C4956A', marginTop: 12 }}>Camera permission needed</Text>
              </View>
            )}

            <TouchableOpacity style={s.btnSkip} onPress={cancelRecipientScan}>
              <Text style={s.btnSkipText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </SafeAreaView>
      </Modal>

      {/* Sheets — mounted whatever tab is showing (a rename can start on the Ledger tab) */}
        {/* CONTACTS — list / pick / rename / delete + manual add */}
        <Modal visible={contactsVisible} animationType="slide" transparent onRequestClose={() => setContactsVisible(false)}>
          <BuildTag />
          <KeyboardSafe scroll={false}><SafeAreaView edges={['bottom']} style={s.contactsBackdrop}>
            <View style={s.contactsSheet}>
              <Text style={s.label}>📇 CONTACTS</Text>
              <ScrollView style={{ maxHeight: 300 }}>
                {contacts.length === 0
                  ? <Text style={s.empty}>No saved contacts yet. Send to an address, then save it — or add one below.</Text>
                  : contacts.map((c) => (
                    <View key={c.address} style={s.contactRow}>
                      <TouchableOpacity style={{ flex: 1 }} onPress={() => pickContact(c.address)}>
                        <Text style={s.suggestNick}>{c.nickname}</Text>
                        <Text style={s.suggestAddr} numberOfLines={1}>{c.address}</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => startEditContact(c)}><Text style={s.contactAction}>✏️</Text></TouchableOpacity>
                      <TouchableOpacity onPress={() => deleteContact(c.address)}><Text style={s.contactAction}>🗑️</Text></TouchableOpacity>
                    </View>
                  ))}
              </ScrollView>
              <View style={s.contactAddForm}>
                <TextInput style={[s.input, { marginBottom: 6 }]} placeholder="Nickname" placeholderTextColor="#5A3D1A" value={addNick} onChangeText={setAddNick} />
                <TextInput style={[s.input, { marginBottom: 6 }]} placeholder="Seal mark (M_…)" placeholderTextColor="#5A3D1A" value={addAddr} onChangeText={setAddAddr} autoCapitalize="none" />
                <TouchableOpacity style={s.btnLapis} onPress={addManualContact}><Text style={s.btnText}>＋ ADD CONTACT</Text></TouchableOpacity>
              </View>
              <TouchableOpacity style={[s.btnSage, { marginTop: 10 }]} onPress={() => setContactsVisible(false)}><Text style={s.btnText}>CLOSE</Text></TouchableOpacity>
            </View>
          </SafeAreaView></KeyboardSafe>
        </Modal>

        {/* UNLOCK METHOD — phone lock / app passcode / either (item 2) */}
        <Modal visible={unlockSettingsVisible} animationType="slide" transparent onRequestClose={closeUnlockSettings}>
          <BuildTag />
          <KeyboardSafe scroll={false}><SafeAreaView edges={['bottom']} style={s.contactsBackdrop}>
            <View style={s.contactsSheet}>
              <Text style={s.label}>🔒 UNLOCK METHOD</Text>
              {!settingsAuthed ? (
                <>
                  <Text style={[s.sublabel, { marginBottom: 12 }]}>Confirm it's you before changing how MONEY unlocks.</Text>
                  {unlockMode !== 'passcode' ? (
                    <TouchableOpacity style={s.btnLapis} onPress={settingsAuthWithPhone}><Text style={s.btnText}>CONFIRM WITH PHONE LOCK</Text></TouchableOpacity>
                  ) : null}
                  {unlockMode !== 'device' ? (
                    <>
                      <TextInput value={passcodeInput} onChangeText={(t) => setPasscodeInput(t.replace(/[^0-9]/g, ''))} placeholder="Current app passcode" placeholderTextColor="#5A3D1A" keyboardType="number-pad" secureTextEntry maxLength={12} style={[s.passcodeInput, { marginTop: 10 }]} />
                      <TouchableOpacity disabled={passcodeInput.length < 6} style={[s.btnLapis, { marginTop: 8, opacity: passcodeInput.length < 6 ? 0.5 : 1 }]} onPress={() => tryPasscode(async () => setSettingsAuthed(true))}><Text style={s.btnText}>CONFIRM WITH APP PASSCODE</Text></TouchableOpacity>
                    </>
                  ) : null}
                  {passcodeMsg ? <Text style={s.passcodeMsg}>{passcodeMsg}</Text> : null}
                </>
              ) : (
                <>
                  <TouchableOpacity onPress={() => chooseUnlockMode('device')} style={[s.modeRow, unlockMode === 'device' && s.modeRowOn]}><Text style={s.modeTitle}>{unlockMode === 'device' ? '● ' : '○ '}Phone lock only</Text><Text style={s.modeDesc}>Fingerprint, face, PIN, pattern or password — the strongest.</Text></TouchableOpacity>
                  <TouchableOpacity onPress={() => chooseUnlockMode('passcode')} style={[s.modeRow, unlockMode === 'passcode' && s.modeRowOn]}><Text style={s.modeTitle}>{unlockMode === 'passcode' ? '● ' : '○ '}App passcode only</Text><Text style={s.modeDesc}>Needs your 24-word backup first.</Text></TouchableOpacity>
                  <TouchableOpacity onPress={() => chooseUnlockMode('either')} style={[s.modeRow, unlockMode === 'either' && s.modeRowOn]}><Text style={s.modeTitle}>{unlockMode === 'either' ? '● ' : '○ '}Phone lock OR app passcode</Text><Text style={s.modeDesc}>The passcode is a backup if the phone lock fails.</Text></TouchableOpacity>
                  <Text style={[s.label, { marginTop: 14 }]}>{hasAppPasscode ? 'CHANGE APP PASSCODE' : 'CREATE APP PASSCODE'}</Text>
                  <TextInput value={newPass1} onChangeText={(t) => setNewPass1(t.replace(/[^0-9]/g, ''))} placeholder="New passcode (6–12 digits)" placeholderTextColor="#5A3D1A" keyboardType="number-pad" secureTextEntry maxLength={12} style={s.passcodeInput} />
                  <TextInput value={newPass2} onChangeText={(t) => setNewPass2(t.replace(/[^0-9]/g, ''))} placeholder="Repeat it" placeholderTextColor="#5A3D1A" keyboardType="number-pad" secureTextEntry maxLength={12} style={[s.passcodeInput, { marginTop: 8 }]} />
                  <TouchableOpacity style={[s.btnLapis, { marginTop: 8 }]} onPress={saveAppPasscode}><Text style={s.btnText}>SAVE PASSCODE</Text></TouchableOpacity>
                  <Text style={[s.modeDesc, { marginTop: 10 }]}>Honest note: a 6-digit app passcode is weaker than your phone lock — the phone lock is protected by secure hardware, the passcode only by this app. Forgot it? Only your 24 words get you back in.</Text>
                </>
              )}
              {settingsMsg ? <Text style={[s.passcodeMsg, { color: '#C4956A' }]}>{settingsMsg}</Text> : null}
              <TouchableOpacity style={[s.btnSage, { marginTop: 12 }]} onPress={closeUnlockSettings}><Text style={s.btnText}>CLOSE</Text></TouchableOpacity>
            </View>
          </SafeAreaView></KeyboardSafe>
        </Modal>

        {/* SAVE / RENAME a contact */}
        <Modal visible={saveContactAddr !== null} animationType="fade" transparent onRequestClose={() => { setSaveContactAddr(null); setEditContactAddr(null); }}>
          <BuildTag />
          <KeyboardSafe scroll={false}><SafeAreaView edges={['bottom']} style={s.contactsBackdrop}>
            <View style={s.contactsSheet}>
              <Text style={s.label}>{editContactAddr ? '✏️ RENAME CONTACT' : '＋ SAVE CONTACT'}</Text>
              <Text style={[s.suggestAddr, { marginBottom: 10 }]} numberOfLines={1}>{saveContactAddr}</Text>
              <TextInput style={s.input} placeholder="Nickname" placeholderTextColor="#5A3D1A" value={contactNick} onChangeText={setContactNick} autoFocus />
              <View style={{ flexDirection: 'row', gap: 12 }}>
                <TouchableOpacity style={[s.btnSage, { flex: 1 }]} onPress={() => { setSaveContactAddr(null); setEditContactAddr(null); }}><Text style={s.btnText}>SKIP</Text></TouchableOpacity>
                <TouchableOpacity style={[s.btnLapis, { flex: 1 }]} onPress={submitSaveContact}><Text style={s.btnText}>SAVE</Text></TouchableOpacity>
              </View>
            </View>
          </SafeAreaView></KeyboardSafe>
        </Modal>

      {/* Pinned domain bar — stays at the top while the wallet scrolls (Oct 8, B1) */}
      <DomainStrip />

      {/* Wallet tab */}
      <View style={[s.pane, mainTab !== 'wallet' && s.paneHidden]}><KeyboardSafe
        contentContainerStyle={s.scroll}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#D4AF37" colors={['#D4AF37']} progressBackgroundColor="#1A0E04" />}>
        {/* TESTNET BANNER — unmistakable, only rendered on testnet, nothing shown on mainnet */}
        {network === 'testnet' && (
          <View style={s.testnetBanner}>
            <Text style={s.testnetBannerText}>🧪 TESTNET MODE — this is NOT real MONEY</Text>
          </View>
        )}
        {/* HEADER */}
        <View nativeID="app-header" style={[glassCard, s.header]}>
          {/* Native: pulsing clock-ring logo with pulse rings
               Web:    logo image only — 3D chrome orb sits beside it in the header */}
          {Platform.OS !== 'web' ? (
            <View style={{ alignItems:'center', justifyContent:'center', marginBottom: 16 }}>
              <PulseRing size={130} color="#D4AF37" delay={0}    />
              <PulseRing size={130} color="#B8956A" delay={1100} />
              <Animated.View style={[s.logoRing, { marginBottom: 0, transform: [{ scale: logoScale }] }]}>
                <Image source={require('./assets/logo.png')} style={s.logo} resizeMode="contain" />
              </Animated.View>
            </View>
          ) : (
            <View style={{ alignItems:'center', justifyContent:'center', marginBottom: 16 }}>
              <Animated.View style={[s.logoRing, { marginBottom: 0, transform: [{ scale: logoScale }] }]}>
                <Image source={require('./assets/logo.png')} style={s.logo} resizeMode="contain" />
              </Animated.View>
            </View>
          )}
          <Text style={s.title}>Proof of Swarm</Text>
          <Text style={s.tagline}>Money. For Everyone. Forever.</Text>
          {bioKeyActive && (
            <View style={s.sealBadge}><Text style={s.sealBadgeText}>🔐 SEAL ACTIVE</Text></View>
          )}
          {/* Network toggle — tap to switch mainnet ⇄ testnet, no rebuild required */}
          <TouchableOpacity
            style={[s.networkBadge, network === 'testnet' && s.networkBadgeTestnet, switchingNet && { opacity: 0.5 }]}
            onPress={requestNetworkToggle}
            disabled={switchingNet}
            activeOpacity={0.7}
          >
            <Text style={s.networkBadgeText}>
              {switchingNet ? 'Switching network…' : network === 'testnet' ? '🧪 TESTNET · tap for Mainnet' : '🌐 MAINNET · tap for Testnet'}
            </Text>
          </TouchableOpacity>
          {userCount === 0 ? (
            <View style={{ flexDirection:'row', flexWrap:'wrap', alignItems:'center', justifyContent:'center', paddingHorizontal: 8 }}>
              <Text style={s.stat}>Be the first — claim your founding share of </Text>
              <MoneySymbol size={13} color="#B8956A" style={{ marginHorizontal: 2, marginTop: 1 }} />
              <Text style={s.stat}> 1,000,000</Text>
            </View>
          ) : (
            <View style={{ flexDirection:'row', flexWrap:'wrap', alignItems:'center', justifyContent:'center', paddingHorizontal: 8 }}>
              <Text style={s.stat}>{userCount.toLocaleString()} members · next share: </Text>
              <MoneySymbol size={13} color="#B8956A" style={{ marginHorizontal: 2, marginTop: 1 }} />
              <Text style={s.stat}> {Number(reward).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
            </View>
          )}
        </View>

        {/* CLAY SEAL (wallet) — tap the address to copy it; tap the card for the QR,
            which has COPY + SHARE (tester feedback Oct 8, item A) */}
        <TouchableOpacity style={[s.card, glassCard]} onPress={() => setShowMyQR(v => !v)} activeOpacity={0.85}>
          <Text style={s.label}>YOUR CLAY SEAL</Text>
          <Pressable style={s.addrRow} onPress={copySeal} disabled={!address} hitSlop={6}>
            <Text style={[s.addr, { flexShrink: 1 }]} numberOfLines={1}>{address || '…'}</Text>
            <Text style={sealCopied ? s.copiedTag : s.copyTag}>{sealCopied ? '✓ Copied' : '📋 copy'}</Text>
          </Pressable>
          {showMyQR && address ? (
            <View style={s.myQrWrap}>
              <QRCode
                value={address}
                size={160}
                color="#D4AF37"
                backgroundColor="#0E0700"
                quietZone={10}
              />
              <Text style={s.qrLabel}>Show this to receive trades</Text>
              <View style={s.qrBtnRow}>
                <TouchableOpacity style={s.qrBtn} onPress={copySeal} activeOpacity={0.8}>
                  <Text style={s.qrBtnText}>{sealCopied ? '✓ COPIED' : '📋 COPY'}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={s.qrBtn} onPress={shareSeal} activeOpacity={0.8}>
                  <Text style={s.qrBtnText}>↗ SHARE</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <Text style={s.hint}>Tap the seal to copy · tap the card for your QR</Text>
          )}
        </TouchableOpacity>

        {/* BALANCE */}
        <View style={[s.card, glassCard]}>
          <Text style={s.label}>YOUR LEDGER</Text>
          <Animated.View style={[s.balanceRow, { transform: [{ scale: balScale }] }]}>
            <MoneySymbol size={30} color="#7DB87A" style={{ marginRight: 8 }} />
            <Animated.Text style={[s.balance, {
              textShadowColor: '#7DB87A',
              textShadowOffset: { width: 0, height: 0 },
              textShadowRadius: 8,
            }]}>
              {Number(balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </Animated.Text>
          </Animated.View>
          {balance >= 1_000_000 && (
            <Text style={s.millionaire}>🎉 FOUNDING MEMBER OF THE SWARM</Text>
          )}
        </View>

        {/* PHONE NODE (Oct 8, item C) — driven only by a real in-app node; none yet → OFF */}
        <PhoneNodeStatus node={PHONE_NODE} />

        {/* INVITE */}
        <AnimatedPress style={[s.btnAmber, glassButton]} onPress={invite}>
          <Text style={s.btnText}>Invite to the Swarm</Text>
        </AnimatedPress>

        {/* CLAIM */}
        {!claimed && (
          <>
            {/* Invite (ignition) code — the server's one-per-human faucet gate.
                Reachable here whenever this wallet hasn't claimed yet (e.g. right
                after switching to a fresh network's wallet), not just during
                first-time onboarding. */}
            <View style={{ width: '100%', marginBottom: 10, paddingHorizontal: 16 }}>
              <Text style={{ color: '#9A7B4A', fontSize: 11, letterSpacing: 3, textAlign: 'center', marginBottom: 8 }}>
                ✦ BETA CODE
              </Text>
              <TextInput
                ref={walletCodeInputRef}
                value={ignitionCode}
                onChangeText={setIgnitionCode}
                placeholder="enter your beta code"
                placeholderTextColor="#5A3D1A"
                autoCapitalize="characters"
                autoCorrect={false}
                style={{
                  backgroundColor: 'rgba(28,17,4,0.6)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)',
                  borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, color: '#F1E2C0',
                  fontSize: 15, letterSpacing: 2, textAlign: 'center',
                }}
              />
            </View>
            <AnimatedPress style={[s.btnSage, glassButton]} onPress={claim}>
              <View style={{ flexDirection:'row', alignItems:'center', justifyContent:'center', flexWrap:'wrap', gap: 4 }}>
                <Text style={s.btnText}>RECEIVE YOUR FOUNDING SHARE —</Text>
                <MoneySymbol size={14} color="#160B00" style={{ marginTop: 1 }} />
                <Text style={s.btnText}>{isMillion ? ' 1,000,000' : ` ${Number(reward).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</Text>
              </View>
            </AnimatedPress>
          </>
        )}
        {claimed && (
          <View style={[s.btnSage, s.btnDone]}>
            <Text style={s.btnText}>✅ FOUNDING SHARE RECEIVED</Text>
          </View>
        )}

        {/* TRADE (send) */}
        <View style={s.section}>
          <Text style={s.label}>MAKE A TRADE 🔐</Text>

          {/* Recipient row: text input + contacts + QR scan button */}
          <View style={s.recipientRow}>
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]}
              placeholder="Recipient seal mark"
              placeholderTextColor="#5A3D1A"
              value={recipient}
              onChangeText={setRecipient}
              autoCapitalize="none"
            />
            <TouchableOpacity style={s.qrScanBtn} onPress={() => setContactsVisible(true)}>
              <Text style={{ fontSize: 20 }}>📇</Text>
            </TouchableOpacity>
            <AnimatedPress style={s.qrScanBtn} onPress={openRecipientScan}>
              <CameraIrisIcon size={22} color="#D4AF37" />
            </AnimatedPress>
          </View>
          {/* type-ahead: saved contacts matching what's typed (manual paste + QR still work) */}
          {(() => {
            const q = recipient.trim().toUpperCase();
            const matches = q
              ? contacts.filter((c) => c.address !== q && (c.nickname.toUpperCase().includes(q) || c.address.includes(q))).slice(0, 4)
              : [];
            return matches.length > 0 ? (
              <View style={s.suggestBox}>
                {matches.map((c) => (
                  <TouchableOpacity key={c.address} style={s.suggestRow} onPress={() => setRecipient(c.address)}>
                    <Text style={s.suggestNick}>{c.nickname}</Text>
                    <Text style={s.suggestAddr} numberOfLines={1}>{c.address}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            ) : null;
          })()}

          <TextInput
            style={s.input}
            placeholder="Amount"
            placeholderTextColor="#5A3D1A"
            keyboardType="numeric"
            value={amount}
            onChangeText={setAmount}
          />
          <AnimatedPress style={s.btnLapis} onPress={send}>
            <Text style={s.btnText}>🔐 INSCRIBE TRADE</Text>
          </AnimatedPress>
        </View>

        {/* About MONEY link */}
        <TouchableOpacity
          style={{ alignItems: 'center', paddingVertical: 10, marginBottom: 4 }}
          onPress={() => setMainTab('about')}
        >
          <Text style={{ color: '#5A3D1A', fontSize: 12, letterSpacing: 1 }}>WHAT IS MONEY? →</Text>
        </TouchableOpacity>

        {/* Wallet backup / restore (key recovery) */}
        <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 24, paddingVertical: 6, marginBottom: 10 }}>
          <TouchableOpacity onPress={() => setOnboardingStep(50)}>
            <Text style={{ color: '#9A7B4A', fontSize: 12, letterSpacing: 1 }}>🔑 BACK UP WALLET</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => openRestore(0)}>
            <Text style={{ color: '#9A7B4A', fontSize: 12, letterSpacing: 1 }}>♻️ RESTORE WALLET</Text>
          </TouchableOpacity>
        </View>
        {/* How the app unlocks — phone lock / app passcode / either (item 2) */}
        <TouchableOpacity onPress={openUnlockSettings} style={{ alignItems: 'center', paddingVertical: 6, marginBottom: 10 }}>
          <Text style={{ color: '#9A7B4A', fontSize: 12, letterSpacing: 1 }}>🔒 UNLOCK: {unlockMode === 'device' ? 'PHONE LOCK' : unlockMode === 'passcode' ? 'APP PASSCODE' : 'PHONE LOCK OR PASSCODE'} ›</Text>
        </TouchableOpacity>

        {/* Build footer — which binary + commit is running (tester screenshots) */}
        <Text style={s.versionFooter}>MONEY v{APP_VERSION} · build {APP_BUILD} · {GIT_COMMIT}</Text>
      </KeyboardSafe></View>

      {/* Ledger tab — the public record, with its own pull-to-refresh */}
      <View style={[s.pane, mainTab !== 'ledger' && s.paneHidden]}>
        <ScrollView contentContainerStyle={s.scroll} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#D4AF37" colors={['#D4AF37']} progressBackgroundColor="#1A0E04" />}>
        {/* CLAY TABLETS (ledger) */}
        <View style={s.section}>
          <Text style={s.label}>THE CLAY TABLETS — PUBLIC RECORD</Text>
          <Text style={s.sublabel}>Every trade. Forever. Cannot be erased.</Text>
          {txs.length === 0
            ? <Text style={s.empty}>No trades yet. Be the first to inscribe.</Text>
            : txs.map((tx, i) => (
              <View key={i} style={[s.tablet, tx.reason === 'disconnect_penalty' && s.tabletPenalty]}>
                <View style={s.tabletHeader}>
                  <Text style={s.tabletNum}>ENTRY {txs.length - i}</Text>
                  <Text style={s.tabletTime}>{formatTxTime(tx)}</Text>
                </View>
                <View style={s.tabletRow}>
                  <Text style={s.tabletFromLabel}>FROM</Text>
                  {canNameAddr(tx.from, address)
                    ? <TouchableOpacity style={{ flex: 1 }} onPress={() => nameLedgerAddr(tx.from)}>
                        <Text style={s.tabletAddr} numberOfLines={1}>{displayAddr(tx.from, contacts)}</Text>
                      </TouchableOpacity>
                    : <Text style={s.tabletAddr} numberOfLines={1}>{displayAddr(tx.from, contacts)}</Text>}
                </View>
                <View style={s.tabletRow}>
                  <Text style={s.tabletFromLabel}>TO  </Text>
                  {canNameAddr(tx.to, address)
                    ? <TouchableOpacity style={{ flex: 1 }} onPress={() => nameLedgerAddr(tx.to)}>
                        <Text style={s.tabletAddr} numberOfLines={1}>{displayAddr(tx.to, contacts)}</Text>
                      </TouchableOpacity>
                    : <Text style={s.tabletAddr} numberOfLines={1}>{displayAddr(tx.to, contacts)}</Text>}
                </View>
                <View style={s.tabletAmtRow}>
                  {tx.reason === 'disconnect_penalty'
                    ? <Text style={s.tabletPenaltyBadge}>⚖️ ABSENCE LEVY</Text>
                    : null}
                  <MoneyAmount value={tx.amount} size={13} color="#7DB87A" textStyle={s.tabletAmt} />
                </View>
              </View>
            ))}
        </View>
        </ScrollView>
      </View>

      {/* Contacts tab — same list / rename / delete / add as the pick-a-recipient sheet */}
      <View style={[s.pane, mainTab !== 'contacts' && s.paneHidden]}>
        <KeyboardSafe contentContainerStyle={s.scroll}>
          <View style={[s.card, glassCard, { marginTop: 14 }]}>
            <Text style={s.label}>📇 CONTACTS</Text>
            {contacts.length === 0
              ? <Text style={s.empty}>No saved contacts yet. Send to an address, then save it — or add one below.</Text>
              : contacts.map((c) => (
                <View key={c.address} style={s.contactRow}>
                  <TouchableOpacity style={{ flex: 1 }} onPress={() => { setRecipient(c.address); setMainTab('wallet'); }}>
                    <Text style={s.suggestNick}>{c.nickname}</Text>
                    <Text style={s.suggestAddr} numberOfLines={1}>{c.address}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => startEditContact(c)}><Text style={s.contactAction}>✏️</Text></TouchableOpacity>
                  <TouchableOpacity onPress={() => deleteContact(c.address)}><Text style={s.contactAction}>🗑️</Text></TouchableOpacity>
                </View>
              ))}
            <View style={s.contactAddForm}>
              <TextInput style={[s.input, { marginBottom: 6 }]} placeholder="Nickname" placeholderTextColor="#5A3D1A" value={addNick} onChangeText={setAddNick} />
              <TextInput style={[s.input, { marginBottom: 6 }]} placeholder="Seal mark (M_…)" placeholderTextColor="#5A3D1A" value={addAddr} onChangeText={setAddAddr} autoCapitalize="none" />
              <TouchableOpacity style={s.btnLapis} onPress={addManualContact}><Text style={s.btnText}>＋ ADD CONTACT</Text></TouchableOpacity>
            </View>
          </View>
        </KeyboardSafe>
      </View>

      {/* Human tab — 🛂 Prove you're human */}
      {/* (Human and About mount only while showing — nothing to keep, and the animated
          tiles start fresh each visit.) */}
      {mainTab === 'human' && (
        <View style={s.pane}>
          <ScrollView contentContainerStyle={[s.scroll, { paddingTop: 8, paddingHorizontal: 12 }]}>
            {humanCard}
          </ScrollView>
        </View>
      )}

      {/* About tab */}
      {mainTab === 'about' && <View style={s.pane}>{aboutScroll}</View>}

      {/* Bottom tab bar — only on the wallet route; never on lock / onboarding / backup / restore */}
      <TabBar model={tabBarModel({ route, mainTab, keyboardOpen })} onSelect={setMainTab} />
    </SafeAreaView>
    </ScreenWrapper>
  );
}

// ── Root shell — renders the deep-space background + depth frame ONCE, behind
//    EVERY screen (wrapped or not). Gyro tilt is read once here. ─────────────
export default function App() {
  const tilt = useTilt();
  return (
    <SafeAreaProvider>
      <View style={{ flex: 1, backgroundColor: IS_WEB ? 'transparent' : '#0E0700' }}>
        {Platform.OS !== 'web' && <HoloBackground tilt={tilt} />}
        {Platform.OS !== 'web' && <DepthFrame />}
        <AppInner />
        <BuildTag />
      </View>
    </SafeAreaProvider>
  );
}

// ── Styles ─────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  root:   { flex: 1, backgroundColor: IS_WEB ? '#0E0700' : 'transparent' },  // native: dark base + starfield come from ScreenWrapper/HoloBackground; web unchanged
  scroll: { paddingBottom: 60 },

  // ── Header ──────────────────────────────────────────────────────────────
  // A glass card like the others (glassCard supplies fill, rim, radius, glow) —
  // tester feedback Oct 8, B1 (was a solid edge-to-edge #130A00 block).
  header: {
    alignItems: 'center', paddingVertical: 18, paddingHorizontal: 16,
    marginHorizontal: 16, marginTop: 14,
    borderTopWidth: 2, borderTopColor: 'rgba(255,236,170,0.22)',
    borderBottomWidth: 4, borderBottomColor: 'rgba(0,0,0,0.7)',
  },
  logoRing: {
    width: 130, height: 130, borderRadius: 65, overflow: 'hidden',
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.9, shadowRadius: 28, elevation: 20,
    borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.6)',
  },
  logo:    { width: 130, height: 130 },
  title:   { fontSize: 26, color: '#D4AF37', fontWeight: 'bold', letterSpacing: 5, marginBottom: 4 },
  tagline: { fontSize: 15, color: '#B8956A', fontStyle: 'italic', letterSpacing: 1, marginBottom: 8 },
  stat:    { fontSize: 13, color: '#C4956A', textAlign: 'center', letterSpacing: 0.5 },

  sealBadge: {
    backgroundColor: 'rgba(42,21,8,0.8)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.4)',
    borderRadius: 20, paddingHorizontal: 14, paddingVertical: 5, marginBottom: 10,
  },
  sealBadgeText: { color: '#D4AF37', fontSize: 11, fontWeight: 'bold', letterSpacing: 2 },

  // ── Network toggle (mainnet ⇄ testnet) ──────────────────────────────────
  networkBadge: {
    backgroundColor: 'rgba(42,21,8,0.8)', borderWidth: 1, borderColor: 'rgba(125,184,122,0.4)',
    borderRadius: 20, paddingHorizontal: 14, paddingVertical: 5, marginBottom: 10,
  },
  networkBadgeTestnet: { borderColor: 'rgba(230,160,40,0.7)', backgroundColor: 'rgba(60,38,4,0.85)' },
  networkBadgeText:    { color: '#7DB87A', fontSize: 11, fontWeight: 'bold', letterSpacing: 1 },
  // Build footer — small, grey, unobtrusive (the per-screen label is BuildTag)
  // Unlock method + app passcode (Oct device test, items 1 + 2)
  altAuthLink:    { color: '#C4956A', fontSize: 13, letterSpacing: 0.5, textAlign: 'center', textDecorationLine: 'underline' },
  passcodeInput:  { backgroundColor: 'rgba(28,17,4,0.6)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)', borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, color: '#F1E2C0', fontSize: 18, letterSpacing: 6, textAlign: 'center' },
  passcodeMsg:    { color: '#ef4444', fontSize: 13, textAlign: 'center', marginTop: 10 },
  modeRow:        { borderWidth: 1, borderColor: 'rgba(212,175,55,0.25)', borderRadius: 12, padding: 12, marginTop: 8 },
  modeRowOn:      { borderColor: '#D4AF37', backgroundColor: 'rgba(212,175,55,0.08)' },
  modeTitle:      { color: '#E8C873', fontSize: 14, fontWeight: 'bold' },
  modeDesc:       { color: '#9A7B4A', fontSize: 12, marginTop: 3, lineHeight: 17 },
  versionFooter:  { color: '#5A4A36', fontSize: 10, letterSpacing: 0.5, textAlign: 'center', marginTop: 18, marginBottom: 8 },
  // Unmistakable — high-contrast, full-width, always the first thing visible on testnet.
  testnetBanner: {
    backgroundColor: '#E6A028', paddingVertical: 8, paddingHorizontal: 12,
    alignItems: 'center', justifyContent: 'center',
  },
  testnetBannerText: { color: '#1A0A00', fontSize: 13, fontWeight: 'bold', letterSpacing: 0.5, textAlign: 'center' },

  // ── Glass cards ──────────────────────────────────────────────────────────
  card: {
    backgroundColor: 'rgba(30,14,4,0.82)',
    margin: 16, padding: 20, borderRadius: 18, alignItems: 'center',
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.22)',
    borderTopColor: 'rgba(255,255,255,0.12)', borderTopWidth: 2,
    borderBottomColor: 'rgba(0,0,0,0.7)', borderBottomWidth: 4,
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.35, shadowRadius: 24, elevation: 20,
  },
  label:      { color: '#C4956A', fontSize: 11, letterSpacing: 2.5, marginBottom: 8 },
  sublabel:   { color: '#5A3D1A', fontSize: 11, letterSpacing: 1, marginBottom: 12, fontStyle: 'italic' },
  addr:       { color: '#E8C87A', fontSize: 13, fontFamily: 'monospace', letterSpacing: 0.5 },
  hint:       { color: '#9A7B4A', fontSize: 11, marginTop: 6 },   // readable on the card (Oct 8, B2; was #4A2E10)
  balanceRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 4 },
  balance:    { color: '#7DB87A', fontSize: 40, fontWeight: 'bold', letterSpacing: -1 },
  millionaire:{ color: '#D4AF37', fontSize: 12, marginTop: 8, fontWeight: 'bold', textAlign: 'center', letterSpacing: 1.5 },

  // ── Buttons — 3D lifted, glowing ─────────────────────────────────────────
  btnAmber: {
    backgroundColor: '#7A5010', margin: 16, marginBottom: 8, padding: 18, borderRadius: 16,
    alignItems: 'center', borderWidth: 1, borderColor: 'rgba(212,175,55,0.5)',
    borderTopColor: 'rgba(255,255,255,0.18)', borderTopWidth: 2,
    borderBottomColor: 'rgba(0,0,0,0.55)', borderBottomWidth: 5,
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 14 }, shadowOpacity: 0.50, shadowRadius: 22, elevation: 20,
  },
  btnSage: {
    backgroundColor: '#1E3A1C', margin: 16, marginTop: 8, padding: 18, borderRadius: 16,
    alignItems: 'center', borderWidth: 1, borderColor: 'rgba(125,184,122,0.4)',
    borderTopColor: 'rgba(255,255,255,0.14)', borderTopWidth: 2,
    borderBottomColor: 'rgba(0,0,0,0.55)', borderBottomWidth: 5,
    shadowColor: '#7DB87A', shadowOffset: { width: 0, height: 14 }, shadowOpacity: 0.45, shadowRadius: 22, elevation: 20,
  },
  btnLapis: {
    backgroundColor: '#162A3E', padding: 16, borderRadius: 16,
    alignItems: 'center', marginTop: 8, borderWidth: 1, borderColor: 'rgba(74,110,140,0.5)',
    borderTopColor: 'rgba(255,255,255,0.08)', borderTopWidth: 1,
    shadowColor: '#4A6E8C', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.35, shadowRadius: 14, elevation: 10,
  },
  btnDone: { backgroundColor: '#142012', borderColor: 'rgba(58,90,55,0.4)' },
  btnText: { color: '#F5E6C8', fontWeight: 'bold', fontSize: 15, letterSpacing: 1.5 },
  btnGold: {
    backgroundColor: '#C9A832', padding: 18, borderRadius: 16,
    alignItems: 'center', width: '100%', marginTop: 12,
    borderTopColor: 'rgba(255,255,255,0.30)', borderTopWidth: 2,
    borderBottomColor: 'rgba(0,0,0,0.55)', borderBottomWidth: 5,
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 14 }, shadowOpacity: 0.75, shadowRadius: 26, elevation: 24,
  },
  btnDisabled: { backgroundColor: '#2E1A0A', opacity: 0.5 },
  btnSkip:     { marginTop: 14, alignItems: 'center', paddingVertical: 10 },
  btnSkipText: { color: '#5A3D1A', fontSize: 13, letterSpacing: 1 },

  section: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 },
  input: {
    backgroundColor: 'rgba(20,10,4,0.8)', color: '#E8C87A', padding: 14,
    marginVertical: 6, borderRadius: 12, borderWidth: 1,
    borderColor: 'rgba(212,175,55,0.2)', fontFamily: 'monospace',
    borderTopColor: 'rgba(255,255,255,0.05)', borderTopWidth: 1,
  },

  // ── Clay Tablet ledger entries — glass panels ────────────────────────────
  tablet: {
    backgroundColor: 'rgba(30,12,4,0.7)',
    padding: 16, marginVertical: 6, borderRadius: 14,
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.15)',
    borderTopColor: 'rgba(255,255,255,0.06)', borderTopWidth: 1.5,
    borderLeftWidth: 4, borderLeftColor: 'rgba(196,149,106,0.7)',
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.12, shadowRadius: 10, elevation: 6,
  },
  tabletPenalty: { borderLeftColor: 'rgba(139,58,31,0.8)', borderColor: 'rgba(90,32,16,0.5)' },
  tabletHeader:  { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8, borderBottomWidth: 1, borderBottomColor: 'rgba(61,32,8,0.8)', paddingBottom: 6 },
  tabletNum:     { color: '#8B5E3C', fontSize: 10, fontWeight: 'bold', letterSpacing: 2.5 },
  tabletTime:    { color: '#5A3D1A', fontSize: 10 },
  tabletRow:     { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 3 },
  tabletFromLabel: { color: '#6B4423', fontSize: 10, fontFamily: 'monospace', marginRight: 8, marginTop: 1, fontWeight: 'bold', letterSpacing: 1 },
  tabletAddr:    { color: '#B8956A', fontSize: 11, fontFamily: 'monospace', flex: 1 },
  tabletAmtRow:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: 'rgba(61,32,8,0.6)' },
  tabletAmt:     { color: '#7DB87A', fontSize: 17, fontWeight: 'bold', fontFamily: 'monospace' },
  tabletPenaltyBadge: { color: '#C4703A', fontSize: 11, fontWeight: 'bold', letterSpacing: 1 },
  empty:         { color: '#4A2E10', textAlign: 'center', marginTop: 20, fontStyle: 'italic' },

  // ── Onboarding shared ───────────────────────────────────────────────────
  fullCenter:       { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  loadingText:      { color: '#5A3D1A', fontSize: 16, fontStyle: 'italic', letterSpacing: 2 },
  onboardScroll:    { flexGrow: 1, justifyContent: 'center' },
  onboardCenter:    { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  bigIcon:          { fontSize: 80, marginBottom: 16 },
  onboardTitle:     { fontSize: 30, color: '#D4AF37', fontWeight: 'bold', textAlign: 'center', marginBottom: 8, letterSpacing: 2 },
  onboardSub:       { fontSize: 15, color: '#B8956A', fontStyle: 'italic', textAlign: 'center', marginBottom: 4, letterSpacing: 0.5 },
  onboardCard: {
    backgroundColor: 'rgba(28,10,2,0.88)',
    borderRadius: 16, padding: 20, borderWidth: 1,
    borderColor: 'rgba(212,175,55,0.22)',
    borderTopColor: 'rgba(255,255,255,0.12)', borderTopWidth: 2,
    borderBottomColor: 'rgba(0,0,0,0.65)', borderBottomWidth: 4,
    marginVertical: 16, width: '100%',
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.30, shadowRadius: 22, elevation: 16,
  },
  onboardCardTitle: { color: '#D4AF37', fontSize: 11, letterSpacing: 3, fontWeight: 'bold', marginBottom: 12 },
  onboardBody:      { color: '#B8956A', fontSize: 14, lineHeight: 24, marginBottom: 4 },

  // Terms / Oath
  termRow:        { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 14 },
  termBoxWrap: { width: 34, height: 34, marginRight: 8, marginTop: -2, alignItems: 'center', justifyContent: 'center' },
  termGlowOuter: { position: 'absolute', width: 34, height: 34, borderRadius: 11, backgroundColor: 'rgba(212,175,55,0.14)' },
  termGlowInner: { position: 'absolute', width: 30, height: 30, borderRadius: 9, backgroundColor: 'rgba(212,175,55,0.28)' },
  termBox: { width: 26, height: 26, borderRadius: 6, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  termBoxOff: { backgroundColor: 'transparent', borderColor: 'rgba(212,175,55,0.35)' },
  termBoxChecked: { backgroundColor: '#D4AF37', borderColor: '#F1D98A' },
  termCheck: { color: '#160B00', fontWeight: '900', fontSize: 18, lineHeight: 20, includeFontPadding: false },
  termText:  { color: '#8B7355', fontSize: 13, flex: 1, lineHeight: 20 },
  termBrand: { color: '#D4AF37', fontWeight: 'bold' },

  // ── Camera / face scan ──────────────────────────────────────────────────
  cameraContainer:      { flex: 1, backgroundColor: '#060300', alignItems: 'center' },
  progressBar:          { width: '100%', height: 3, backgroundColor: 'rgba(42,21,8,0.8)', marginTop: 8 },
  progressFill:         { height: 3, backgroundColor: '#D4AF37', shadowColor: '#D4AF37', shadowOffset: {width:0,height:0}, shadowOpacity: 0.8, shadowRadius: 6 },
  faceCounter:          { color: '#D4AF37', fontSize: 13, marginTop: 12, letterSpacing: 3 },
  faceTitle:            { color: '#F5E6C8', fontSize: 18, fontWeight: 'bold', marginBottom: 12, letterSpacing: 4 },
  camera:               { width: width, height: width * 1.2 },
  cameraPlaceholder:    { backgroundColor: '#060300', alignItems: 'center', justifyContent: 'center' },
  cameraPlaceholderText:{ fontSize: 60 },
  faceOvalContainer:    { flex: 1, alignItems: 'center', justifyContent: 'center' },
  photoRejectOverlay:   { position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: 'rgba(180,20,20,0.88)', paddingVertical: 12, paddingHorizontal: 16, alignItems: 'center' },
  photoRejectText:      { color: '#fff', fontSize: 14, fontWeight: 'bold', textAlign: 'center' },
  faceOval:             { width: width * 0.55, height: width * 0.75, borderRadius: (width * 0.75) / 2, borderWidth: 3, borderColor: '#D4AF37', borderStyle: 'dashed' },
  faceInstructionBox:   { alignItems: 'center', padding: 20, width: '100%' },
  faceIcon:             { fontSize: 36, marginBottom: 8 },
  faceInstruction:      { color: '#F5E6C8', fontSize: 18, fontWeight: 'bold', textAlign: 'center', letterSpacing: 1 },
  autoCountdownRow:     { flexDirection: 'row', alignItems: 'center', marginBottom: 24, gap: 12 },
  countdownRingSmall:   { width: 44, height: 44, borderRadius: 22, borderWidth: 3, borderColor: '#3a3020', alignItems: 'center', justifyContent: 'center' },
  countdownRingActive:  { borderColor: '#D4AF37' },
  countdownNumberSmall: { color: '#4a3a20', fontSize: 18, fontWeight: 'bold' },
  countdownNumberActive:{ color: '#D4AF37' },
  autoCapLabel:         { color: '#7A5C3A', fontSize: 14 },

  // ── Pose status bar (step 2) ────────────────────────────────────────────
  poseStatusBar:        { marginTop: 10, paddingVertical: 7, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center', width: '100%' },
  poseStatusSearching:  { backgroundColor: 'rgba(80,60,20,0.35)' },
  poseStatusOk:         { backgroundColor: 'rgba(34,197,94,0.18)' },
  poseStatusBad:        { backgroundColor: 'rgba(239,68,68,0.18)' },
  poseStatusText:       { fontSize: 13, fontWeight: '600', textAlign: 'center' },
  poseTextSearching:    { color: '#9A7A4A' },
  poseTextOk:           { color: '#22c55e' },
  poseTextBad:          { color: '#ef4444' },

  // ── Liveness ────────────────────────────────────────────────────────────
  livenessRightCol: {
    position: 'absolute',
    right: 14,
    top: 16,
    alignItems: 'center',
    zIndex: 10,
    gap: 8,
  },
  livenessCard: {
    width: 84,
    height: 84,
    borderRadius: 12,
    backgroundColor: 'rgba(212, 175, 55, 0.93)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: '#D4AF37',
    shadowColor: '#D4AF37',
    shadowOpacity: 0.9,
    shadowRadius: 18,
    elevation: 14,
  },
  livenessCardOk: {
    backgroundColor: 'rgba(125, 184, 122, 0.93)',
    borderColor: '#7DB87A',
    shadowColor: '#7DB87A',
  },
  livenessNumText: { fontSize: 52, fontWeight: 'bold', color: '#160B00', lineHeight: 62 },
  livenessSay:     { color: '#D4AF37', fontSize: 10, fontWeight: 'bold', letterSpacing: 2 },
  tapConfirmBtn:   { backgroundColor: '#2A4A27', borderWidth: 1, borderColor: '#4A7A45', borderRadius: 10, paddingVertical: 12, paddingHorizontal: 24, marginTop: 10 },
  tapConfirmText:  { color: '#7DB87A', fontSize: 16, fontWeight: 'bold', letterSpacing: 1 },

  // Hand guide (right column, below number)
  handGuide: {
    alignItems: 'center',
    marginTop: 6,
    backgroundColor: 'rgba(30, 14, 2, 0.80)',
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: '#6B3A1F',
    borderStyle: 'dashed',
    paddingVertical: 10,
    paddingHorizontal: 8,
    width: 84,
  },
  handGuideIcon:    { fontSize: 32, marginBottom: 4 },
  handCountdownRing:{ width: 40, height: 40, borderRadius: 20, borderWidth: 3, borderColor: '#D4AF37', alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  handCountdownNum: { color: '#D4AF37', fontSize: 20, fontWeight: 'bold' },
  handGuideLabel:   { color: '#B8956A', fontSize: 9, textAlign: 'center', lineHeight: 13, letterSpacing: 0.5 },

  // ── Liveness voice UI ────────────────────────────────────────────────────
  micRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    marginBottom: 6,
  },
  micIcon:        { fontSize: 26 },
  listeningLabel: { color: '#D4AF37', fontSize: 13, fontWeight: 'bold', letterSpacing: 2 },
  transcriptText: {
    color: '#8B7355', fontSize: 12, fontStyle: 'italic', marginTop: 4,
    textAlign: 'center', paddingHorizontal: 20,
  },

  // Tap fallback box
  tapFallbackBox: {
    alignItems: 'center', marginTop: 16, paddingHorizontal: 24,
    paddingVertical: 16, marginHorizontal: 24,
    backgroundColor: 'rgba(30,14,4,0.7)',
    borderRadius: 16, borderWidth: 1, borderColor: 'rgba(212,175,55,0.25)',
  },
  tapFallbackLabel: { color: '#8B7355', fontSize: 13, marginBottom: 12, textAlign: 'center' },
  tapFallbackNumBtn: {
    width: 90, height: 90, borderRadius: 45,
    backgroundColor: 'rgba(212,175,55,0.15)',
    borderWidth: 2, borderColor: '#D4AF37',
    alignItems: 'center', justifyContent: 'center',
  },
  tapFallbackNumText: { fontSize: 48, fontWeight: 'bold', color: '#D4AF37', lineHeight: 54 },

  // ── Transaction seal verification — 3-step progress bar ────────────────
  txStepBar:        { flexDirection: 'row', gap: 6, marginHorizontal: 32, marginBottom: 8 },
  txStepSegment:    { flex: 1, height: 4, borderRadius: 2, backgroundColor: '#2A1508' },
  txStepSegmentDone:{ backgroundColor: '#D4AF37' },

  // Voice challenge (step 2) ────────────────────────────────────────────────
  txVoiceContainer: { alignItems: 'center', paddingVertical: 24, width: '100%', paddingHorizontal: 32 },
  txVoicePrompt:    { color: '#8B7355', fontSize: 14, marginBottom: 20 },
  txVoiceCard:      { width: 120, height: 120, borderRadius: 16, backgroundColor: 'rgba(212,175,55,0.12)', borderWidth: 2, borderColor: '#D4AF37', alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  txVoiceNum:       { fontSize: 72, fontWeight: 'bold', color: '#D4AF37', lineHeight: 80 },
  txVoiceSub:       { color: '#4A2E10', fontSize: 12, fontStyle: 'italic', marginBottom: 24 },

  // ── Re-auth ─────────────────────────────────────────────────────────────
  reAuthHeader: { alignItems: 'center', paddingVertical: 20 },
  reAuthIcon:   { fontSize: 48, marginBottom: 8 },
  reAuthTitle:  { color: '#D4AF37', fontSize: 20, fontWeight: 'bold', letterSpacing: 3, marginBottom: 4 },
  reAuthSub:    { color: '#8B7355', fontSize: 14, textAlign: 'center' },
  countdownContainer: { alignItems: 'center', paddingVertical: 20, width: '100%', paddingHorizontal: 32 },
  countdownRing:      { width: 80, height: 80, borderRadius: 40, borderWidth: 4, borderColor: '#D4AF37', alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  countdownNumber:    { color: '#D4AF37', fontSize: 36, fontWeight: 'bold' },
  countdownLabel:     { color: '#7A5C3A', fontSize: 14 },

  // ── Formation (step 5) — Forge Scene ────────────────────────────────────
  forgeScene: {
    alignItems: 'center', paddingTop: 32, paddingBottom: 16,
    backgroundColor: '#050200',
    borderBottomWidth: 1, borderBottomColor: 'rgba(212,175,55,0.08)',
  },
  galaxyLabel: { color: '#3A2408', fontSize: 11, letterSpacing: 3, marginBottom: 12 },

  forgeContainer:  { width: 220, height: 220, alignSelf: 'center', marginBottom: 4 },
  hammerWrap:      { position: 'absolute', top: 4, left: 64, zIndex: 3 },
  forgeSparks:     { position: 'absolute', top: 120, left: 46, zIndex: 2 },
  forgeAnvilSect:  { position: 'absolute', bottom: 0, left: 0, right: 0, alignItems: 'center', zIndex: 1 },
  forgeLogoWrap:   { marginBottom: -12 },
  anvilTop:        { width: 154, height: 24, backgroundColor: '#3A3525', borderRadius: 4 },
  anvilBody:       { width: 68,  height: 44, backgroundColor: '#2E2A1A' },
  anvilBase:       { width: 154, height: 20, backgroundColor: '#3A3525', borderRadius: 4 },

  starDayLabel: { color: '#D4AF37', fontSize: 14, fontWeight: 'bold', letterSpacing: 4, marginTop: 8 },
  formProgressBar: {
    width: width * 0.72, height: 4, backgroundColor: 'rgba(42,21,8,0.6)',
    borderRadius: 2, marginTop: 14, overflow: 'hidden',
  },
  formProgressFill: {
    height: 4, backgroundColor: '#D4AF37', borderRadius: 2,
    shadowColor: '#D4AF37', shadowOffset: {width:0,height:0}, shadowOpacity:0.8, shadowRadius:4,
  },
  streakText: { color: '#C4903A', fontSize: 14, letterSpacing: 0.5 },

  // Locked share card — glass with gold border glow
  lockedCard: {
    backgroundColor: 'rgba(12,6,0,0.85)',
    margin: 16, padding: 22, borderRadius: 18, alignItems: 'center',
    borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)',
    borderTopColor: 'rgba(255,255,255,0.10)', borderTopWidth: 1.5,
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.4, shadowRadius: 24, elevation: 16,
  },
  lockedLabel:  { color: '#D4AF37', fontSize: 11, letterSpacing: 3, marginBottom: 8 },
  lockedAmount: { color: '#F5E6C8', fontSize: 30, fontWeight: 'bold', letterSpacing: 1 },
  lockedLock:   { color: '#7A5C3A', fontSize: 13, marginTop: 8 },
  meltBadge:    { color: '#D4AF37', fontSize: 11, marginTop: 6, fontWeight: 'bold', letterSpacing: 1 },

  // Identity melt cards
  meltSection: { margin: 16, marginTop: 4 },
  meltTitle:   { color: '#D4AF37', fontSize: 13, fontWeight: 'bold', letterSpacing: 3, marginBottom: 10 },
  meltSub:     { color: '#7A5C3A', fontSize: 12, lineHeight: 18, marginBottom: 14 },
  meltFooter:  { color: '#4A2E10', fontSize: 11, textAlign: 'center', marginTop: 12, fontStyle: 'italic' },

  kycBox: {
    backgroundColor: 'rgba(15,8,0,0.7)',
    borderLeftWidth: 3, borderLeftColor: 'rgba(212,175,55,0.25)',
    borderRadius: 10, padding: 14, marginBottom: 14,
  },
  kycHeading: { color: '#8B6030', fontSize: 12, fontWeight: 'bold', letterSpacing: 1.5, marginBottom: 8 },
  kycBody:    { color: '#5A3D1A', fontSize: 12, lineHeight: 20, fontStyle: 'italic' },

  idCard: {
    backgroundColor: 'rgba(20,10,2,0.75)',
    borderRadius: 12, borderWidth: 1,
    borderColor: 'rgba(212,175,55,0.12)',
    borderTopColor: 'rgba(255,255,255,0.05)', borderTopWidth: 1,
    marginBottom: 8, overflow: 'hidden',
  },
  idCardFilled: {
    borderColor: 'rgba(125,184,122,0.4)',
    shadowColor: '#7DB87A', shadowOffset: {width:0,height:4}, shadowOpacity:0.2, shadowRadius:8, elevation:4,
  },
  idCardHeader:    { flexDirection: 'row', alignItems: 'center', padding: 14 },
  idCardIconWrap:  { marginRight: 10, width: 22, alignItems: 'center' },
  idCardLabel:     { color: '#8B7355', fontSize: 13, fontWeight: 'bold', letterSpacing: 0.5 },
  idCardLabelFilled:{ color: '#7DB87A' },
  idCardPreview:   { color: '#5A7A56', fontSize: 11, marginTop: 2 },
  idCardWorth:     { color: '#C4903A', fontSize: 12, fontWeight: 'bold', marginRight: 8 },
  idCardChevron:   { color: '#4A2E10', fontSize: 11 },
  idCardInput: {
    backgroundColor: 'rgba(10,5,0,0.9)', color: '#E8C87A', padding: 14,
    borderTopWidth: 1, borderTopColor: 'rgba(212,175,55,0.15)',
    fontFamily: 'monospace', fontSize: 14,
  },

  // Ignite button — the call to action
  btnIgnite: {
    backgroundColor: '#C9A832', margin: 16, padding: 20, borderRadius: 18,
    alignItems: 'center',
    borderTopColor: 'rgba(255,255,255,0.2)', borderTopWidth: 1.5,
    shadowColor: '#D4AF37', shadowOffset: { width: 0, height: 12 }, shadowOpacity: 0.7, shadowRadius: 24, elevation: 20,
  },
  btnIgniteText: { color: '#0E0700', fontWeight: 'bold', fontSize: 16, letterSpacing: 2 },

  btnCheckIn: {
    backgroundColor: 'rgba(26,42,58,0.8)', margin: 16, padding: 16, borderRadius: 14,
    alignItems: 'center', borderWidth: 1, borderColor: 'rgba(74,110,140,0.5)',
    borderTopColor: 'rgba(255,255,255,0.07)', borderTopWidth: 1,
  },
  btnCheckedIn: { backgroundColor: 'rgba(26,42,24,0.8)', borderColor: 'rgba(74,122,69,0.5)' },

  missionCard: {
    backgroundColor: 'rgba(28,10,2,0.80)', margin: 16, padding: 20, borderRadius: 16,
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.18)',
    borderTopColor: 'rgba(255,255,255,0.07)', borderTopWidth: 1.5,
    alignItems: 'center',
    shadowColor: '#D4AF37', shadowOffset: {width:0,height:4}, shadowOpacity:0.12, shadowRadius:12, elevation:6,
  },
  missionTitle: { color: '#D4AF37', fontSize: 11, letterSpacing: 3, fontWeight: 'bold', marginBottom: 12 },
  missionIcon:  { fontSize: 40, marginBottom: 10 },
  missionTask:  { color: '#B8956A', fontSize: 15, textAlign: 'center', lineHeight: 22, marginBottom: 16 },
  btnMission: {
    backgroundColor: 'rgba(42,26,8,0.8)', padding: 14, borderRadius: 12,
    alignItems: 'center', width: '100%',
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.2)',
  },
  btnMissionDone: { backgroundColor: 'rgba(26,42,24,0.8)', borderColor: 'rgba(58,90,55,0.4)' },

  gatesCard: {
    backgroundColor: 'rgba(28,10,2,0.80)', margin: 16, padding: 20, borderRadius: 16,
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.12)',
    borderTopColor: 'rgba(255,255,255,0.05)', borderTopWidth: 1,
  },
  gateRow:        { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  gateIcon:       { fontSize: 16, marginRight: 10, width: 24 },
  gateGreen:      {},
  gateYellow:     {},
  gateGray:       { opacity: 0.4 },
  gateLabel:      { color: '#B8956A', fontSize: 13, letterSpacing: 0.5 },
  gateLabelFaded: { color: '#3A2008' },

  // ── Ignition (step 6) ───────────────────────────────────────────────────
  ignitionTitle:  { fontSize: 44, color: '#D4AF37', fontWeight: 'bold', letterSpacing: 8, textAlign: 'center', marginBottom: 8 },
  ignitionSub:    { fontSize: 18, color: '#B8956A', fontStyle: 'italic', textAlign: 'center', marginBottom: 20, letterSpacing: 1 },
  ignitionAmount: { fontSize: 40, color: '#D4AF37', fontWeight: 'bold', textAlign: 'center', marginTop: 8, letterSpacing: -1 },
  ignitionCoin:   { fontSize: 22, color: '#7DB87A', fontWeight: 'bold', textAlign: 'center', letterSpacing: 5, marginBottom: 12 },
  ignitionMsg:    { color: '#8B7355', fontSize: 13, textAlign: 'center', lineHeight: 22 },

  // ── QR seal / recipient verify ─────────────────────────────────────────
  myQrWrap: {
    alignItems: 'center', paddingVertical: 16,
    borderTopWidth: 1, borderTopColor: 'rgba(212,175,55,0.15)', marginTop: 12,
  },
  qrLabel: {
    color: '#B8956A', fontSize: 12, letterSpacing: 1.5, marginTop: 12, textAlign: 'center',
  },
  // Seal address copy/share (Oct 8, item A)
  addrRow:   { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', paddingVertical: 6, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, borderStyle: 'dashed', borderColor: 'rgba(212,175,55,0.35)' },
  copyTag:   { color: '#C4956A', fontSize: 11, marginLeft: 8 },
  copiedTag: { color: '#7DB87A', fontSize: 11, fontWeight: 'bold', marginLeft: 8 },
  qrBtnRow:  { flexDirection: 'row', marginTop: 14 },
  qrBtn:     { marginHorizontal: 5, paddingVertical: 10, paddingHorizontal: 18, borderRadius: 12, backgroundColor: 'rgba(90,55,10,0.85)', borderWidth: 1.5, borderColor: 'rgba(255,236,175,0.6)', borderBottomColor: 'rgba(70,42,4,0.85)' },
  qrBtnText: { color: '#F5E6C8', fontWeight: 'bold', fontSize: 13, letterSpacing: 1 },
  // Pinned domain strip on the wallet (Oct 8, B1)
  domainStrip:     { paddingVertical: 7, backgroundColor: 'rgba(14,8,2,0.78)', borderBottomWidth: 1, borderBottomColor: 'rgba(212,175,55,0.28)' },
  domainStripText: { textAlign: 'center', color: 'rgba(232,200,122,0.9)', fontSize: 10, letterSpacing: 3.5, fontWeight: '600', textShadowColor: 'rgba(212,175,55,0.35)', textShadowOffset: { width: 0, height: 0 }, textShadowRadius: 8 },
  // Phone node row (Oct 8, item C)
  nodeRow:    { flexDirection: 'row', alignItems: 'center', marginHorizontal: 16, marginTop: 4, marginBottom: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, borderWidth: 1 },
  nodeRowOff: { backgroundColor: 'rgba(20,12,3,0.70)', borderColor: 'rgba(154,123,74,0.22)' },
  nodeRowOn:  { backgroundColor: 'rgba(14,26,12,0.82)', borderColor: 'rgba(125,184,122,0.55)' },
  nodeIcon:   { fontSize: 20, marginRight: 12 },
  nodeDot:    { width: 10, height: 10, borderRadius: 5, backgroundColor: '#7DB87A', marginRight: 12 },
  nodeTitle:  { fontSize: 12, fontWeight: 'bold', letterSpacing: 1.5 },
  nodeSub:    { fontSize: 12, lineHeight: 16, marginTop: 2 },
  // Bottom tab bar + panes + Back button (human-check job)
  pane:       { flex: 1 },
  paneHidden: { display: 'none' },
  tabBar:     { flexDirection: 'row', zIndex: 10, backgroundColor: '#0E0802', borderTopWidth: 1, borderTopColor: 'rgba(212,175,55,0.35)' },
  tabItem:    { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 7, paddingBottom: 6, borderTopWidth: 2, borderTopColor: 'transparent' },
  tabItemActive: { borderTopColor: '#D4AF37', backgroundColor: 'rgba(90,55,10,0.45)' },
  tabIcon:    { fontSize: 19 },
  tabLabel:   { color: '#8B7355', fontSize: 10, letterSpacing: 0.6, marginTop: 2, fontWeight: '600' },
  tabLabelActive: { color: '#F1D98A' },
  backBtn:    { alignSelf: 'flex-start', marginBottom: 14, paddingVertical: 10, paddingHorizontal: 16, borderRadius: 14, borderWidth: 1.5, borderColor: 'rgba(212,175,55,0.5)', backgroundColor: 'rgba(90,55,10,0.55)' },
  backBtnText:{ color: '#F5E6C8', fontSize: 14, fontWeight: 'bold', letterSpacing: 0.8 },
  // About: sticky jump-chips + 🛂 human-check card
  chipBar:   { paddingVertical: 8, backgroundColor: 'rgba(14,8,2,0.92)', borderBottomWidth: 1, borderBottomColor: 'rgba(212,175,55,0.28)' },
  chip:      { marginHorizontal: 4, paddingVertical: 7, paddingHorizontal: 12, borderRadius: 16, borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)', backgroundColor: 'rgba(28,17,4,0.85)' },
  chipHuman: { backgroundColor: 'rgba(90,55,10,0.9)', borderColor: 'rgba(255,236,175,0.6)' },
  chipText:  { color: '#E8C87A', fontSize: 12, letterSpacing: 0.4 },
  hcCard:    { marginTop: 18, alignItems: 'stretch', backgroundColor: 'rgba(20,12,3,0.88)', borderColor: 'rgba(212,175,55,0.45)' },
  hcTitle:   { color: '#D4AF37', fontSize: 17, fontWeight: 'bold', textAlign: 'center', letterSpacing: 0.5 },
  hcBody:    { color: '#C9A877', fontSize: 13, lineHeight: 19, textAlign: 'center', marginTop: 6 },
  hcRows:    { marginTop: 14, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(212,175,55,0.2)', overflow: 'hidden' },
  hcRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 12, backgroundColor: 'rgba(28,17,4,0.55)' },
  hcRowActive: { backgroundColor: 'rgba(90,55,10,0.35)' },
  hcNet:     { color: '#E8C87A', fontSize: 12, fontWeight: 'bold', letterSpacing: 1 },
  hcState:   { fontSize: 13, fontWeight: 'bold' },
  hcYes:     { color: '#7DB87A' },
  hcWait:    { color: '#C9A877' },
  hcCached:  { color: '#8B7355', fontSize: 10, marginTop: 2 },
  hcJoined:  { color: '#7DB87A', fontSize: 14, fontWeight: 'bold', textAlign: 'center', marginTop: 14 },
  hcBtn:     { marginTop: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, borderWidth: 1.5, alignItems: 'center' },
  hcBtnOn:   { backgroundColor: '#C9A832', borderColor: 'rgba(255,242,200,0.9)', borderBottomColor: 'rgba(70,42,4,0.85)' },
  hcBtnOff:  { backgroundColor: 'rgba(28,17,4,0.6)', borderColor: 'rgba(154,123,74,0.3)' },
  hcBtnBeta: { backgroundColor: 'rgba(90,55,10,0.85)', borderColor: 'rgba(255,236,175,0.6)', borderBottomColor: 'rgba(70,42,4,0.85)' },
  hcBtnText: { color: '#F5E6C8', fontSize: 14, fontWeight: 'bold', letterSpacing: 0.8 },
  hcBtnSub:  { color: '#C9A877', fontSize: 11, marginTop: 3, textAlign: 'center' },
  hcMock:    { color: '#EBC39B', fontSize: 11, textAlign: 'center', marginTop: 6 },
  hcPrivacy: { marginTop: 14, padding: 12, borderRadius: 12, backgroundColor: 'rgba(10,6,1,0.55)', borderWidth: 1, borderColor: 'rgba(212,175,55,0.15)' },
  hcPrivacyHead:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 2 },
  hcPrivacyTitle: { color: '#D4AF37', fontSize: 10, letterSpacing: 2, fontWeight: 'bold' },
  hcPrivacyChevron: { color: '#D4AF37', fontSize: 11 },
  hcPrivacyText:  { color: '#B8956A', fontSize: 12, lineHeight: 18, marginTop: 8 },
  recipientRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10,
  },
  qrScanBtn: {
    width: 48, height: 48, borderRadius: 12,
    backgroundColor: 'rgba(212,175,55,0.08)',
    borderWidth: 1, borderColor: 'rgba(212,175,55,0.35)',
    alignItems: 'center', justifyContent: 'center',
  },
  // ── Address book (contacts) ──
  suggestBox:   { backgroundColor: 'rgba(212,175,55,0.06)', borderRadius: 10, borderWidth: 1, borderColor: 'rgba(212,175,55,0.2)', marginBottom: 10, overflow: 'hidden' },
  suggestRow:   { paddingVertical: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(212,175,55,0.12)' },
  suggestNick:  { color: '#D4AF37', fontSize: 14, fontWeight: '600' },
  suggestAddr:  { color: '#9A7B4A', fontSize: 11, letterSpacing: 0.5 },
  contactsBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  contactsSheet:    { backgroundColor: '#1A120A', borderRadius: 16, borderWidth: 1, borderColor: 'rgba(212,175,55,0.3)', padding: 18 },
  contactRow:       { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: 'rgba(212,175,55,0.12)' },
  contactAction:    { fontSize: 18, paddingHorizontal: 4 },
  contactAddForm:   { marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: 'rgba(212,175,55,0.15)' },
  // QR frame overlay on camera
  qrOverlay: {
    flex: 1, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  qrFrame: {
    width: 200, height: 200,
    position: 'relative',
  },
  qrCorner: {
    position: 'absolute', width: 28, height: 28,
    borderColor: '#D4AF37', borderWidth: 3,
  },
  qrTL: { top: 0, left: 0,  borderRightWidth: 0, borderBottomWidth: 0 },
  qrTR: { top: 0, right: 0, borderLeftWidth: 0,  borderBottomWidth: 0 },
  qrBL: { bottom: 0, left: 0,  borderRightWidth: 0, borderTopWidth: 0 },
  qrBR: { bottom: 0, right: 0, borderLeftWidth: 0,  borderTopWidth: 0 },
  qrHint: {
    color: '#D4AF37', fontSize: 13, letterSpacing: 1, marginTop: 16,
    textAlign: 'center',
  },
});
