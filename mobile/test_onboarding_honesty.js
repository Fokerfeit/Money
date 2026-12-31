// test_onboarding_honesty.js — onboarding says only what the app really does
// (feature/human-check-screen). Every probe must pass; exit 0.
//
//   Oath tablet 1  : the phone lock confirms it's you; nothing biometric leaves the phone
//   Oath tablet 2  : "device check" (not built) is gone
//   Oath tablet 3  : MONEY logo no longer splits the sentence
//   Seal Forged    : "Phone lock ✅" only (no face scan exists)
//   Forging ritual : "beta code", never "invite code", in anything the user reads
//
// App.js is JSX and can't run under plain Node, so structure is source-scanned and the
// oath wording is EXECUTED (the TERMS array literal is evaluated).
'use strict';
const fs = require('fs');
const path = require('path');

let fails = 0;
const ok  = (m) => console.log(`   ✅  ${m}`);
const bad = (m) => { fails++; console.log(`   ❌  ${m}`); };
const check = (c, m, d) => (c ? ok(m) : bad(d ? `${m} — ${d}` : m));

const SRC = fs.readFileSync(path.join(__dirname, 'App.js'), 'utf8').replace(/\r\n/g, '\n');
const stripped = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/ .*$/gm, '');   // block, whole-line and trailing comments

const OATH = (() => { const i = SRC.indexOf('// ── Step 12: The Oath'); const j = SRC.indexOf('// ── Step', i + 10); return i >= 0 && j > i ? SRC.slice(i, j) : ''; })();
check(OATH.length > 1000, 'Oath screen (step 12) found');

console.log('\n── Oath tablets (executed) ──');
const m = OATH.match(/const TERMS = (\[[\s\S]*?\n    \]);/);
const TERMS = m ? Function('"use strict"; return ' + m[1])() : [];
check(Array.isArray(TERMS) && TERMS.length === 2, 'the oath has exactly 2 tablets (the unbuilt "device check" is removed)', `found ${TERMS.length}`);
check(/phone lock/i.test(TERMS[0]) && /fingerprint, face or PIN/.test(TERMS[0]) && /confirm it is you/i.test(TERMS[0]), 'tablet 1: the phone lock (fingerprint, face or PIN) confirms it is you');
check(/nothing biometric leaves your phone/.test(TERMS[0]), 'tablet 1: "nothing biometric leaves your phone"');
check(!/face capture|image deleted|hash only|device check|personal data stored/i.test(TERMS.join(' | ')), 'no tablet mentions face capture, image deletion, hashing a face or a device check');
check(/^Swear: one seal per human — any forgery voids your MONEY$/.test(TERMS[TERMS.length - 1]), 'last tablet: the swear sentence is unchanged');
const init = SRC.match(/const \[termChecks, setTermChecks\] = useState\((\[[^\]]*\])\)/);
check(init && JSON.parse(init[1]).length === TERMS.length && JSON.parse(init[1]).every((v) => v === false), 'checkbox state has one unchecked box per tablet (so "SWEAR ALL" still gates correctly)');
check(/const allChecked = termChecks\.every\(Boolean\)/.test(OATH), 'the continue button still needs every tablet ticked');

console.log('\n── Oath tablet 2 (the swear sentence): ONE plain <Text> — no row / flex tricks ──');
const last = OATH.slice(OATH.indexOf('i === TERMS.length - 1'), OATH.indexOf(') : (', OATH.indexOf('i === TERMS.length - 1')));
check(/<Text style=\{s\.termText\}>\s*\n\s*\{term\.replace\(\/ MONEY\$\/, ' '\)\}\s*\n\s*<MoneySymbol[^>]*\/>\s*\n\s*<Text style=\{s\.termBrand\}>\{' MONEY'\}<\/Text>\s*\n\s*<\/Text>/.test(last),
  'the whole sentence is one <Text>: words, then the logo inline, then a nested gold "MONEY" <Text>');
check(!/flexDirection|flexWrap|termInline|flex: ?0|<View/.test(last.replace(/<MoneySymbol[^>]*\/>/, '')), 'no row, no wrap, no flex override, no wrapping <View> around the sentence (that layout is what cut it off on Android)');
check(!/termInline/.test(SRC), 'the old termInline style is gone');
check(/termBrand: *\{[^}]*#D4AF37[^}]*bold/.test(SRC), 'the nested MONEY word is gold + bold');
{ // executed: the pieces re-assemble into the exact sentence, nothing dropped
  const head = TERMS[TERMS.length - 1].replace(/ MONEY$/, ' ');
  check(head + 'MONEY' === 'Swear: one seal per human — any forgery voids your MONEY', 'EXECUTED: head + logo + "MONEY" reassemble to "Swear: one seal per human — any forgery voids your MONEY"');
  check(head === 'Swear: one seal per human — any forgery voids your ', 'EXECUTED: the text before the logo ends in a space, so the logo sits right after "your"');
}

console.log('\n── Phone bug 2: Oath tick-boxes ──');
check(/const TermBox = \(\{ checked \}\)/.test(SRC) && /<TermBox checked=\{termChecks\[i\]\} \/>/.test(OATH), 'tick-boxes are drawn by one TermBox component driven by the checked state');
{
  const css = (name) => (SRC.match(new RegExp('\\n  ' + name + ': *\\{([^}]*)\\}')) || [])[1] || '';
  const on = css('termBoxChecked'), off = css('termBoxOff'), chk = css('termCheck'), box = css('termBox');
  check(/backgroundColor: '#D4AF37'/.test(on) && /borderColor: '#[0-9A-Fa-f]{6}'/.test(on), 'TICKED: solid gold fill + a gold border');
  check(/backgroundColor: 'transparent'/.test(off) && /borderColor: 'rgba\(212,175,55,0\.[0-9]+\)'/.test(off), 'UNTICKED: transparent (no fill) + a dim gold outline');
  check(/fontWeight: '900'/.test(chk) && /color: '#160B00'/.test(chk) && Number((chk.match(/fontSize: (\d+)/) || [])[1]) >= 16, 'the tick is bold, dark and big enough to read');
  check(!/shadow|elevation/.test(box + on + off), 'the box styles use no shadow/elevation (they render unpredictably on Android)');
  const TB = SRC.slice(SRC.indexOf('const TermBox ='), SRC.indexOf('// A clear way out of Back up'));
  check(/checked \? <View pointerEvents="none" style=\{s\.termGlowOuter\}/.test(TB) && /checked \? <View pointerEvents="none" style=\{s\.termGlowInner\}/.test(TB), 'the soft gold glow = two stacked translucent rings, drawn ONLY when ticked');
  check(/termGlowOuter:[^}]*rgba\(212,175,55,0\.1/.test(SRC) && /termGlowInner:[^}]*rgba\(212,175,55,0\.2/.test(SRC), 'glow rings are translucent gold (outer fainter than inner)');
  check(/style=\{\[s\.termBox, checked \? s\.termBoxChecked : s\.termBoxOff\]\}/.test(TB) && !/glassTermBox/.test(TB + OATH), 'the ticked style is applied LAST and no glass style can override its fill (that override is why ticked looked untouched on the phone)');
}

console.log('\n── Phone bug 3: intro on two lines ──');
check(/>Your keys never leave your phone\.<\/Text>\s*\n\s*<Text[^>]*>Press each tablet to swear:<\/Text>/.test(OATH), '"Your keys never leave your phone." and "Press each tablet to swear:" are two separate lines');
check(!/leave your phone\. Press/.test(SRC), 'no run-together version is left');

console.log('\n── Phone bug 4: Oath pins the domain strip ──');
{
  const head = OATH.slice(OATH.indexOf('return ('), OATH.indexOf('<ScrollView'));
  check(/<ScreenWrapper domainBar=\{false\}>/.test(head) && /<DomainStrip \/>/.test(head), 'Oath: floating label switched off and a DomainStrip pinned ABOVE the ScrollView');
  check(head.indexOf('<SafeAreaView') >= 0 && head.indexOf('<SafeAreaView') < head.indexOf('<DomainStrip />') && OATH.indexOf('<DomainStrip />') < OATH.indexOf('<ScrollView'), 'order: SafeAreaView → DomainStrip → ScrollView (so scrolled content can never slide under the label)');
}

console.log('\n── Phone bug 5: Seal Forged card has no blank gaps ──');
{
  const SF = (() => { const i = SRC.indexOf('if (onboardingStep === 4) {'); const j = SRC.indexOf('✦ NETWORK', i); return i >= 0 && j > i ? SRC.slice(i, j) : ''; })();
  check(SF.length > 500 && SF.includes('Seal Forged'), 'Seal Forged screen found');
  check(!/\\n/.test(SF), 'no "\\n" line-break characters anywhere in the Seal Forged card (each was a blank gap)');
  check(/Your seal is forged\./.test(SF) && /1,000,000 is waiting in the Common Treasury\./.test(SF) && /Enter your beta code, then press IGNITE to claim your founding share\./.test(SF), 'all three sentences are still there, word for word');
}

console.log('\n── Seal Forged pins the domain strip (floating label used to sit over the green check) ──');
{
  const i4 = SRC.indexOf('if (onboardingStep === 4) {');
  const head = SRC.slice(i4, SRC.indexOf('<View style={s.fullCenter}>', i4));
  check(head.length > 50 && /<ScreenWrapper domainBar=\{false\}>/.test(head), 'Seal Forged: floating domain label switched off (domainBar={false})');
  check(/<SafeAreaView style=\{s\.root\}>[\s\S]*<DomainStrip \/>[\s\S]*<KeyboardSafe/.test(head) && head.indexOf('<SafeAreaView') < head.indexOf('<DomainStrip />') && head.indexOf('<DomainStrip />') < head.indexOf('<KeyboardSafe'), 'order: SafeAreaView → DomainStrip → KeyboardSafe, so the strip is pinned ABOVE the scrolling content and can never overlap the ✓');
  check((head.match(/<DomainStrip \/>/g) || []).length === 1, 'exactly one strip on the screen (no doubled label)');
  check(/<CheckSeal size=\{80\} \/>/.test(SRC.slice(i4, SRC.indexOf('✦ NETWORK', i4))), 'the green ✓ itself is still there (success screen)');
}

console.log('\n── Phone bug 6: no pre-ticked ✓ before anything is done ──');
{
  const S3 = (() => { const i = SRC.indexOf('if (onboardingStep === 3) {'); const j = SRC.indexOf('if (onboardingStep === 35) {', i); return SRC.slice(i, j); })();
  const S35 = (() => { const i = SRC.indexOf('if (onboardingStep === 35) {'); const j = SRC.indexOf('if (onboardingStep === 4) {', i); return SRC.slice(i, j); })();
  const S4 = (() => { const i = SRC.indexOf('if (onboardingStep === 4) {'); const j = SRC.indexOf('✦ NETWORK', i); return SRC.slice(i, j); })();
  check(S3.includes('Forge Your Seal') && !/CheckSeal/.test(S3) && /<SealMedallion size=\{80\} \/>/.test(S3), '"Forge Your Seal" (step 3) shows the neutral seal medallion, not a ✓');
  check(S35.includes('Seal Set') && !/CheckSeal/.test(S35) && /<SealMedallion size=\{80\} \/>/.test(S35), 'step 35 (before the lock is confirmed) shows the neutral medallion too');
  check(/<CheckSeal size=\{80\} \/>/.test(S4) && S4.includes('Seal Forged'), '✓ is kept ONLY on "Seal Forged", i.e. after success');
  check((stripped.match(/<CheckSeal /g) || []).length === 1, 'CheckSeal is used on exactly one screen');
}

console.log('\n── Seal Forged ──');
check(/<Text style=\{s\.onboardSub\}>Phone lock ✅<\/Text>/.test(SRC), 'Seal Forged shows "Phone lock ✅"');
check(!/Face ✅/.test(SRC), 'no "Face ✅" anywhere (there is no face scan)');

console.log('\n── Forging ritual / beta code ──');
check(/② Enter your beta code/.test(SRC), 'forging ritual step 2 says "Enter your beta code"');
check(!/invite code/i.test(stripped), 'no "invite code" in anything the user can read');
check(!/Allow face capture|Allow device check/.test(SRC), 'old oath strings are gone from the file');

console.log('\n── Rulings: Oath card, step-3 screen, no face-capture claims ──');
check(/>Your keys never leave your phone\.<\/Text>/.test(SRC), 'Oath card says "Your keys never leave your phone."');
check(!/stored raw|Only hashes/i.test(stripped), 'the "Nothing is stored raw. Only hashes." claim is gone');
const STEP35 = (() => { const i = SRC.indexOf('if (onboardingStep === 35) {'); const j = SRC.indexOf('onPress={testPin}', i); return i >= 0 && j > i ? SRC.slice(i, j) : ''; })();
check(STEP35.length > 200, 'step 35 screen found');
check(/<Text style=\{s\.onboardTitle\}>Seal Set<\/Text>/.test(STEP35), 'step 35 title is "Seal Set"');
check(/Your phone lock now guards your wallet\./.test(STEP35), 'step 35 body: "Your phone lock now guards your wallet."');
check(!/Face Inscribed|binds your face|body seal — /.test(stripped), 'no "Face Inscribed" / "binds your face" anywhere');
// every user-visible string: no claim that the app captures, scans or stores a face
const BANNED = /face capture|binds your face|Face Inscribed|Face ✅|image deleted|face scan|scan your face|your face is|face data|[^_A-Za-z]facial[^_A-Za-z]|(we|will) (scan|capture|store|keep) (your )?face/i;
const visible = stripped.split(String.fromCharCode(10));   // every code line: a claim can sit in any string or JSX text
const hit = visible.filter((l) => BANNED.test(l));
check(hit.length === 0, 'sweep: no visible line claims face capture / scan / storage', hit.map((l) => l.trim().slice(0, 80)).join(' | '));
// dead pose-ritual code can never be reached: nothing sends the user to step 2
check(!/setOnboardingStep\(2\)/.test(stripped) && !/onboardingStep === 2\) \{\s*\n\s*return \(/.test(stripped), 'the old face-pose step (2) is unreachable: nothing navigates to it and no screen renders for it');

console.log('\n── Server invite-code wording → beta code (executed) ──');
const fe = require('./friendly_errors');
check(fe.friendlyServerError('A valid invite code is required to seal.') === 'Beta code not valid.', 'server "A valid invite code is required to seal." → "Beta code not valid."');
check(fe.friendlyServerError('This invite code has already been used — one seal per code.') === 'Beta code already used.', 'server "This invite code has already been used…" → "Beta code already used."');
check(fe.friendlyServerError('Too many attempts, slow down') === 'Too many attempts, slow down', 'other server messages pass through unchanged');
check(fe.friendlyServerError('Invalid invite code') === 'Invalid beta code' && fe.friendlyServerError('bad Invite Code!') === 'bad Beta code!', 'any other message that says "invite code" still gets "beta code"');
check(fe.friendlyServerError(undefined) === '' && fe.friendlyServerError(null) === '' && fe.friendlyServerError({}) === '', 'non-string error → empty string (never "undefined")');
const sites = [...stripped.matchAll(/Rejected by \$\{netName\(net\)\}: \$\{([^}]+)\}/g)].map((x) => x[1]);
check(sites.length === 2 && sites.every((x) => x === 'friendlyServerError(r.error)'), 'both rejection alerts (ignition + claim) show the translated message', sites.join(', '));
check(!/\$\{r\.error\}/.test(stripped), 'no alert still prints the raw server error');
check(/import \{ friendlyServerError \} from '\.\/friendly_errors'/.test(SRC), 'App.js imports friendly_errors');

console.log(`\n  ${fails === 0 ? '🎉' : '💥'}  Onboarding honesty: ${fails === 0 ? 'ALL PROBES PASS' : fails + ' FAILURE(S)'}\n`);
process.exit(fails === 0 ? 0 : 1);
