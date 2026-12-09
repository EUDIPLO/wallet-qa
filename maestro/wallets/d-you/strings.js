// d-you's screen texts, for the selectors in this folder. Read from the Sandbox build
// 0.102.0-Sandbox (org.sprind.wallet.sandbox) on Android with the phone in German.
//
// Maestro matches selectors as full-string regexes, ignoring case: escape . ? ( ) [ ] + * |
// in the texts. Read new texts from `maestro hierarchy`, not from screenshots.
//
// Sets output.t.<key> for the flows, e.g. tapOn: ${output.t.close}, and output.chooser for
// Android's app chooser.

// German is the only language read so far. For a second one, add its texts and join the
// variants per key into one regex, as maestro/wallets/paradym/strings.js does.
const LANG = 'de';
const TEXTS = {
  // Issuance offer (read from 0.103.3): the card with its name, "Daten anzeigen" opens a
  // sheet with the claim names and a "Schließen" button.
  offerTitle: 'Dieser Nachweis wird hinzugefügt:',
  showClaims: 'Daten anzeigen',
  claimsSheet: 'Tabelle schließen', // accessibility label of the sheet's backdrop
  add: 'Hinzufügen',
  // Issuance errors: d-you refuses an issuer it cannot verify, before it shows the offer,
  // and shows the same title when the issuance itself fails (that text is English even with
  // the phone in German: "Something went wrong issuing your document(s)").
  issuanceError: 'Oops! Es ist ein Fehler aufgetreten',
  issuerNotVerified: 'Der Anbieter konnte nicht verifiziert werden\\..*',
  close: 'Schließen', // the X on the offer and error screens (accessibility label), and the sheet's button
  // Presentation: error dialog over the consent screen.
  presentationError: 'Etwas ist schiefgelaufen',
  errorOk: 'Alles klar',
  // Consent screen. Seen only behind the error dialog, in a screenshot: confirm these with
  // `maestro hierarchy` once a request gets through.
  consentQuestion: 'Möchtest du Daten mit dem Dienst teilen\\?',
  decline: 'Ablehnen',
  next: 'Weiter',
};

const asked = typeof WALLET_LANG === 'undefined' ? '' : String(WALLET_LANG || '').toLowerCase();
const unknown = asked.split(/[\s,]+/).filter((lang) => lang && lang !== LANG);
if (unknown.length)
  throw new Error(
    'The d-you adapter has no texts for WALLET_LANG=' + unknown.join(', ') +
      '; it knows ' + LANG + ' (maestro/wallets/d-you/strings.js)',
  );
output.t = TEXTS;
output.languages = LANG;

// Android's app chooser lists d-you's builds by their labels: "d-you", "d-you Dev",
// "d-you Sandbox". WALLET_LABEL picks one (default: the Sandbox build). The chooser title
// names the preselected app: "Mit d-you Sandbox öffnen" / "Open with d-you Sandbox".
const label =
  typeof WALLET_LABEL === 'undefined' || !WALLET_LABEL ? 'd-you Sandbox' : String(WALLET_LABEL);
const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
output.chooser = {
  label: escaped,
  title: '(?:Mit ' + escaped + ' öffnen|Open with ' + escaped + ')',
};
