// Localization. Each file in js/i18n registers a dictionary; CV.t is the active one.
// The language comes from ?lang= in the page URL (the host passes Visual Studio's UI language).
// Missing keys fall back to English, so a partial translation still works.
(function () {
  window.CV = window.CV || {};

  const FALLBACK = 'en';
  const requested = new URLSearchParams(location.search).get('lang') || navigator.language || FALLBACK;
  const dictionaries = {};

  function pick() {
    if (dictionaries[requested]) return requested;
    const base = requested.split('-')[0];
    return Object.keys(dictionaries).find((lang) => lang.split('-')[0] === base) || FALLBACK;
  }

  function apply() {
    const lang = pick();
    CV.lang = lang;
    CV.t = Object.assign({}, dictionaries[FALLBACK] || {}, dictionaries[lang] || {});
    document.documentElement.lang = lang;
  }

  CV.i18n = {
    register(lang, strings) {
      dictionaries[lang] = strings;
      apply();
    },
    languages: () => Object.keys(dictionaries),
  };

  apply();
})();
