/*
 * Stockinvoer – invoerlogica.
 * Alleen zuivere functies, zonder scherm of netwerk. Zo testen de tests exact
 * de code die op het toestel draait. Werkt in de browser (window.InvoerLogic)
 * en in Node.js (module.exports).
 *
 * Geen Date.now() en geen toeval hierbinnen: de tijd en de willekeurige
 * bytes komen van buiten.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.InvoerLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------
     Standaardwaarden. Houd ze gelijk met LIMIETEN en PREFIXEN in
     apps-script/Code.gs (een test vergelijkt ze).
     ------------------------------------------------------------------ */
  var DEFAULTS = {
    diameterMinExcl: 11,          // cm; strikt groter (kern = straal 55 mm = 11 cm)
    diameterMax: 100,             // cm; hoogstens
    diameterDecimalen: 2,
    maxDiameters: 10,             // per lijn in de Sheet (L..U)
    printmetersMax: 200000,
    maxPmTermen: 5,               // printmeters per rolformaat: hoogstens zoveel rijen (termen)
    aantalMax: 10000000,
    opmerkingMax: 200,
    maxLijnen: 30,
    // Vaste prefixen gaan vóór de opzoeking in FOLIE ALLES.
    prefixen: {
      FO: { type: 'folie' },
      FK: { type: 'folie' },
      DS: { type: 'aantal', eenheid: 'dozen' },
      DI: { type: 'aantal', eenheid: 'displays' },
      KA: { type: 'aantal', eenheid: 'stuks' },
      KF: { type: 'aantal', eenheid: 'stuks' }
    },
    eenheidStandaard: 'stuks',    // aantal-product zonder vaste prefix
    kernStraalMm: 55,             // de Sheet trekt 55 mm af van de straal
    afwijkingMax: 0.005,          // Sheet vs app: meer dan 0,5 % = afwijking
    ssccPrefix: '154199802502',
    initialenPatroon: '^[A-Z]{2,4}$',
    // Status (AV) van een rij die meetelt als voorraad, zoals de draaitabel Stock nazicht_Nieuw.
    // Het script filtert hiermee de pallets in stock (STATUS_STOCK in Code.gs, de test vergelijkt ze).
    statusStock: ['Gemeten', 'Nieuw', 'Foliestock ongewijzigd']
  };

  function withDefaults(cfg) {
    var out = {}, k;
    for (k in DEFAULTS) out[k] = DEFAULTS[k];
    if (cfg) for (k in cfg) if (cfg[k] !== undefined && cfg[k] !== null) out[k] = cfg[k];
    return out;
  }

  function heeft(obj, key) {
    return obj != null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  }
  function tekst(v) { return String(v === null || v === undefined ? '' : v); }
  function isGetal(v) { return typeof v === 'number' && isFinite(v); }
  function isGeheel(v) { return isGetal(v) && Math.floor(v) === v; }

  /* ==================================================================
     Tekst, zoeken en markeren (zelfde aanpak als Stockzoeker)
     ================================================================== */

  /* Tekst vergelijkbaar maken: kleine letters, accenten weg, dubbele spaties weg. */
  function fold(s) {
    s = tekst(s);
    try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
    return s.toLowerCase().replace(/[´`’]/g, "'").replace(/\s+/g, ' ').trim();
  }

  /* Stuurtekens worden een spatie. Witruimte vooraan en achteraan gaat weg. */
  function schoonTekst(s) {
    return tekst(s).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  }

  /* Tekst die de Sheet als formule zou lezen (formule-injectie). */
  function isFormuleTekst(s) {
    return /^\s*[=+\-@]/.test(tekst(s));
  }

  /* De productlijst uit de verversing klaarmaken voor het zoeken. */
  function bereidProductenVoor(producten, folieKaart, cfg) {
    var c = withDefaults(cfg), gezien = Object.create(null), out = [];
    (producten || []).forEach(function (p) {
      if (!p || typeof p !== 'object') return;
      var naam = tekst(p.naam);
      if (naam.trim() === '') return;          // lege naam overslaan
      if (gezien[naam]) return;                // exact dubbel: de eerste blijft
      gezien[naam] = true;
      var klant = tekst(p.klant).trim();
      var t = productType(naam, folieKaart, c);
      out.push({
        naam: naam, klant: klant, prefix: t.prefix, type: t.type, eenheid: t.eenheid,
        inFolieAlles: t.inFolieAlles, twijfel: t.twijfel,
        _s: fold(naam + ' ' + klant)
      });
    });
    return out;
  }

  /* Zoeken: elk woord moet voorkomen in naam of klant. */
  function zoekProducten(voorbereid, raw, opts) {
    opts = opts || {};
    var max = opts.max == null ? 50 : opts.max;
    var minTekens = opts.minTekens == null ? 2 : opts.minTekens;
    var ruw = tekst(raw);
    if (ruw.trim().length < minTekens) return { terms: [], treffers: [], totaal: 0, teKort: true };
    var terms = fold(ruw).split(' ').filter(Boolean);
    var gevonden = [];
    (voorbereid || []).forEach(function (p, i) {
      for (var j = 0; j < terms.length; j++) if (p._s.indexOf(terms[j]) < 0) return;
      var naam = fold(p.naam), rang = 0;
      for (var k = 0; k < terms.length; k++) if (naam.indexOf(terms[k]) < 0) { rang = 1; break; }
      gevonden.push({ p: p, i: i, rang: rang, naam: naam });
    });
    gevonden.sort(function (a, b) {
      if (a.rang !== b.rang) return a.rang - b.rang;
      if (a.naam !== b.naam) return a.naam < b.naam ? -1 : 1;
      return a.i - b.i;
    });
    return {
      terms: terms,
      treffers: gevonden.slice(0, max).map(function (g) { return g.p; }),
      totaal: gevonden.length,
      teKort: false
    };
  }

  /* Per teken plooien, zodat de posities gelijk blijven aan de originele tekst. */
  function foldChars(s) {
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s[i], f;
      try { f = ch.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) { f = ch; }
      f = f.toLowerCase().replace(/[´`’]/g, "'");
      out += f.length === 1 ? f : ch.toLowerCase();
    }
    return out;
  }

  /* Treffers markeren. Geeft stukken terug die samen exact de tekst vormen. */
  function markeer(text, terms) {
    text = tekst(text);
    if (!terms || !terms.length || !text) return [{ tekst: text, mark: false }];
    var folded = foldChars(text);
    if (folded.length !== text.length) return [{ tekst: text, mark: false }];
    var marks = [];
    terms.forEach(function (t) {
      if (!t) return;
      var from = 0, at;
      while ((at = folded.indexOf(t, from)) >= 0) { marks.push([at, at + t.length]); from = at + t.length; }
    });
    if (!marks.length) return [{ tekst: text, mark: false }];
    marks.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    // Overlappende stukken samenvoegen.
    var samen = [];
    marks.forEach(function (m) {
      var laatste = samen[samen.length - 1];
      if (laatste && m[0] <= laatste[1]) { if (m[1] > laatste[1]) laatste[1] = m[1]; }
      else samen.push([m[0], m[1]]);
    });
    var out = [], pos = 0;
    samen.forEach(function (m) {
      if (m[0] > pos) out.push({ tekst: text.slice(pos, m[0]), mark: false });
      out.push({ tekst: text.slice(m[0], m[1]), mark: true });
      pos = m[1];
    });
    if (pos < text.length) out.push({ tekst: text.slice(pos), mark: false });
    return out;
  }

  /* Zijn de gegevens oud? */
  function isStale(fetchedAt, now, staleMs) {
    if (!fetchedAt) return true;
    return (now - fetchedAt) > staleMs;
  }

  /* Palletnummer met vier cijfers: 42 -> "0042". */
  function padPal(n) {
    if (n == null) return '';
    var s = String(n);
    while (s.length < 4) s = '0' + s;
    return s;
  }

  /* ==================================================================
     Producttype
     ================================================================== */

  /* FO, DS en DI gebruiken een spatie na de prefix; FK, KA en KF een "-". */
  function prefixVan(naam) {
    var m = /^([A-Za-z]{2})[ -]/.exec(tekst(naam));
    return m ? m[1].toUpperCase() : '';
  }

  /* Opzoeking in FOLIE ALLES: zonder hoofdletters, zonder trim (zoals de Sheet). */
  function folieInfo(naam, folieKaart) {
    var key = tekst(naam).toLowerCase();
    return heeft(folieKaart, key) ? folieKaart[key] : null;
  }

  function productType(naam, folieKaart, cfg) {
    var c = withDefaults(cfg);
    var prefix = prefixVan(naam);
    var inFA = !!folieInfo(naam, folieKaart);
    var def = prefix && heeft(c.prefixen, prefix) ? c.prefixen[prefix] : null;
    if (def) {
      var type = (def === 'folie' || def.type === 'folie') ? 'folie' : 'aantal';
      return {
        type: type,
        eenheid: type === 'folie' ? 'm' : (def.eenheid || c.eenheidStandaard),
        prefix: prefix, inFolieAlles: inFA,
        twijfel: type === 'folie' && !inFA
      };
    }
    return {
      type: inFA ? 'folie' : 'aantal',
      eenheid: inFA ? 'm' : c.eenheidStandaard,
      prefix: prefix, inFolieAlles: inFA, twijfel: false
    };
  }

  /* ==================================================================
     Getallen, diameters en het formaat van kolom K
     ================================================================== */

  /* Een getypt getal lezen. Komma en punt mogen allebei. */
  function parseGetal(s, opts) {
    opts = opts || {};
    s = tekst(s).replace(/\s+/g, '');
    if (s === '') return { ok: false, code: 'leeg' };
    if (opts.geheel) {
      if (!/^\d+$/.test(s)) return { ok: false, code: 'geen_geheel' };
      return { ok: true, waarde: Number(s) };
    }
    var m = /^\d+([.,](\d+))?$/.exec(s);
    if (!m) return { ok: false, code: 'geen_getal' };
    // "1.500" kan duizend vijfhonderd betekenen: niet raden.
    if (m[2] !== undefined && m[2].length === 3) return { ok: false, code: 'dubbelzinnig' };
    return { ok: true, waarde: Number(s.replace(',', '.')) };
  }

  /* Printmeters als rijen per rolformaat: [{ meter, aantal }], meter null = nog leeg, aantal standaard 1.
     Geeft het totaal en de termen zoals de lijn ze bewaart: termen = null bij één rij met aantal 1 (gewoon getal).
     Een rij zonder meter telt niet mee; leegRij = de eerste zonder meter met een aantal groter dan 1 (anders -1). */
  function rijenPm(rijen) {
    var termen = [], leegRij = -1;
    (rijen || []).forEach(function (r, i) {
      if (r.meter == null) { if (r.aantal > 1 && leegRij < 0) leegRij = i; return; }
      termen.push({ aantal: r.aantal, meter: r.meter });
    });
    if (!termen.length) return { waarde: null, termen: null, leegRij: leegRij };
    return { waarde: termenSom(termen), termen: termen.length === 1 && termen[0].aantal === 1 ? null : termen, leegRij: leegRij };
  }

  /* De rijen van een bewaarde lijn. Meer termen dan max (lijn uit 1.2.0): één rij met het totaal. */
  function pmRijen(lijn, cfg) {
    var tm = lijn && lijn.printmetersTermen, pm = lijn && typeof lijn.printmeters === 'number' ? lijn.printmeters : null;
    if (Array.isArray(tm) && tm.length && tm.length <= withDefaults(cfg).maxPmTermen) {
      return tm.map(function (x) { return { meter: x.meter, aantal: x.aantal }; });
    }
    return [{ meter: pm, aantal: 1 }];
  }

  /* Diameters lezen: "53,5-11,5", "51", "19 12", "16-" (streepje achteraan telt niet). */
  function parseDiameters(s) {
    var delen = tekst(s).split(/[\s;+\/\-]+/), out = [];
    for (var i = 0; i < delen.length; i++) {
      var d = delen[i];
      if (d === '') continue;
      if (!/^\d+([.,]\d+)?$/.test(d)) return { ok: false, code: 'diameter_ongeldig', deel: d };
      out.push(Number(d.replace(',', '.')));
    }
    return { ok: true, diameters: out };
  }

  function rondDiameter(d) { return Math.round(d * 100) / 100; }

  function formatDiameterTekst(d, dec) {
    return String(rondDiameter(d)).replace('.', dec || ',');
  }

  /* Kolom K: één diameter als getal, meerdere als tekst "53,5-11,5". */
  function formatK(diameters, dec) {
    diameters = diameters || [];
    if (!diameters.length) return '';
    if (diameters.length === 1) return rondDiameter(diameters[0]);
    return diameters.map(function (d) { return formatDiameterTekst(d, dec || ','); }).join('-');
  }

  /* Meer dan 10 diameters: verdelen over extra lijnen (zelfde pallet en product). */
  function splitsLijn(lijn, max) {
    if (max && typeof max === 'object') max = withDefaults(max).maxDiameters;
    if (!isGeheel(max) || max < 1) max = DEFAULTS.maxDiameters;
    var diam = (lijn && lijn.diameters) || [];
    if (diam.length <= max) return [lijn];
    var n = Math.ceil(diam.length / max), out = [];
    for (var i = 0; i < n; i++) {
      var deel = {}, k;
      for (k in lijn) if (Object.prototype.hasOwnProperty.call(lijn, k)) deel[k] = lijn[k];
      deel.diameters = diam.slice(i * max, (i + 1) * max);
      if (Array.isArray(lijn.bevestigd)) deel.bevestigd = lijn.bevestigd.slice();
      if (Array.isArray(lijn.rollen)) deel.rollen = lijn.rollen.slice();
      if (i > 0) { deel.printmeters = null; deel.printmetersTermen = null; deel.opmerking = ''; }
      deel.deel = i + 1;
      deel.delen = n;
      out.push(deel);
    }
    return out;
  }

  /* De lijn zoals ze naar het script gaat. zonderTermen: script ouder dan 1.4.0 (alleen het totaal). */
  function payloadLijn(lijn, opts) {
    lijn = lijn || {};
    var out = {
      product: typeof lijn.product === 'string' ? lijn.product : tekst(lijn.product),
      nietGebruikt: !!lijn.nietGebruikt,
      nieuw: !!lijn.nieuw,
      opmerking: schoonTekst(lijn.opmerking),
      diameters: (lijn.diameters || []).map(rondDiameter),
      printmeters: typeof lijn.printmeters === 'number' ? lijn.printmeters : null,
      aantal: typeof lijn.aantal === 'number' ? lijn.aantal : null,
      rollen: []
    };
    var tm = lijn.printmetersTermen;
    // Alleen termen die exact het totaal geven; anders gaat alleen het totaal (dat telt toch overal mee).
    if (!(opts && opts.zonderTermen) && Array.isArray(tm) && tm.length && termenSom(tm) === out.printmeters) {
      out.printmetersTermen = tm.map(function (x) { return { aantal: x.aantal, meter: x.meter }; });
    }
    return out;
  }
  /* Som van de termen, afgerond op 6 decimalen (zoals termenSom_ in Code.gs): "3x1500,1" geeft 4500.3, geen 4500.299999999999. */
  function termenSom(tm) {
    var som = 0;
    for (var i = 0; i < tm.length; i++) som += (tm[i] && tm[i].aantal) * (tm[i] && tm[i].meter);
    return Math.round(som * 1e6) / 1e6;
  }

  /* ==================================================================
     Validatie. Het script controleert met dezelfde regels en teksten.
     ================================================================== */
  function fout(regel, reden, veld) {
    var f = { ok: false, regel: regel, reden: reden };
    if (veld) f.veld = veld;
    return f;
  }

  function valideerLijn(lijn, ctx, cfg) {
    var c = withDefaults(cfg);
    ctx = ctx || {};
    var i;
    // 1. Vorm van de lijn
    if (!lijn || typeof lijn !== 'object' || Array.isArray(lijn) ||
        typeof lijn.product !== 'string' ||
        typeof lijn.nietGebruikt !== 'boolean' || typeof lijn.nieuw !== 'boolean' ||
        !Array.isArray(lijn.diameters) ||
        !(lijn.printmeters === null || typeof lijn.printmeters === 'number') ||
        !(lijn.aantal === null || typeof lijn.aantal === 'number') ||
        typeof lijn.opmerking !== 'string' ||
        (lijn.rollen !== undefined && !Array.isArray(lijn.rollen))) {
      return fout('lijn_ongeldig', 'Lijn ongeldig.');
    }
    var product = lijn.product;
    // 2–4. Product
    if (product.trim() === '') return fout('product_leeg', 'Kies een product.', 'product');
    if (isFormuleTekst(product)) return fout('product_formule', 'Productnaam mag niet beginnen met =, +, - of @.', 'product');
    if (!heeft(ctx.producten, product)) return fout('product_onbekend', 'Product staat niet in de productlijst (Odoo).', 'product');
    // 5–6. Keuze en rollen
    if (lijn.nietGebruikt && lijn.nieuw) return fout('g_en_h', 'Kies Niet gebruikt of Nieuw toegekomen, niet allebei.', 'keuze');
    if (lijn.rollen && lijn.rollen.length) return fout('rollen_niet_ondersteund', 'Rollen worden pas in fase 2 ondersteund.', 'rollen');

    var type = productType(product, ctx.folie, c).type;
    var diam = lijn.diameters, pm = lijn.printmeters;
    if (type === 'folie') {
      if (lijn.aantal !== null) return fout('aantal_bij_folie', 'Bij folie geef je diameters of printmeters, geen aantal.', 'aantal');
      if (diam.length > c.maxDiameters) return fout('te_veel_diameters', 'Hoogstens ' + c.maxDiameters + ' diameters per lijn.', 'diameters');
      for (i = 0; i < diam.length; i++) {
        if (!isGetal(diam[i])) return fout('diameter_ongeldig', 'Diameter is geen geldig getal.', 'diameters');
      }
      for (i = 0; i < diam.length; i++) {
        if (diam[i] <= c.diameterMinExcl) return fout('diameter_te_klein', 'Diameter moet groter zijn dan ' + c.diameterMinExcl + ' cm.', 'diameters');
      }
      for (i = 0; i < diam.length; i++) {
        if (diam[i] > c.diameterMax) return fout('diameter_te_groot', 'Diameter mag hoogstens ' + c.diameterMax + ' cm zijn.', 'diameters');
      }
      var f = Math.pow(10, c.diameterDecimalen);
      for (i = 0; i < diam.length; i++) {
        if (Math.abs(diam[i] * f - Math.round(diam[i] * f)) > 1e-9) {
          return fout('diameter_decimalen', 'Diameter: hoogstens ' + c.diameterDecimalen + ' cijfers na de komma.', 'diameters');
        }
      }
      if (pm !== null && (!isGetal(pm) || pm <= 0)) return fout('printmeters_ongeldig', 'Printmeters moeten een getal groter dan 0 zijn.', 'printmeters');
      if (pm !== null && pm > c.printmetersMax) return fout('printmeters_te_groot', 'Totaal printmeters (' + pm + ' m) mag hoogstens ' + c.printmetersMax + ' m zijn.', 'printmeters');
      var tm = lijn.printmetersTermen;
      if (tm !== undefined && tm !== null) {
        var tf = fout('printmeters_termen', 'Printmeters: hoogstens ' + c.maxPmTermen + ' rolformaten, elk met een aantal van minstens 1 en een meter groter dan 0.', 'printmeters');
        if (!Array.isArray(tm) || !tm.length || tm.length > c.maxPmTermen || pm === null) return tf;
        for (i = 0; i < tm.length; i++) {
          if (!tm[i] || typeof tm[i] !== 'object' || !isGeheel(tm[i].aantal) || tm[i].aantal < 1 || !isGetal(tm[i].meter) || tm[i].meter <= 0) return tf;
        }
        if (termenSom(tm) !== pm) return tf;   // exact, zoals het script
      }
      if (!diam.length && pm === null) return fout('hoeveelheid_leeg', 'Geef minstens één diameter of printmeters.', 'diameters');
    } else {
      var aantal = lijn.aantal;
      if (lijn.nietGebruikt) return fout('g_alleen_folie', 'Niet gebruikt kan alleen bij folie.', 'keuze');
      if (diam.length || pm !== null || lijn.printmetersTermen != null) return fout('diameters_bij_aantal', 'Bij dit product geef je een aantal, geen diameters of printmeters.', 'diameters');
      if (aantal === null) return fout('aantal_leeg', 'Geef het aantal.', 'aantal');
      if (!isGeheel(aantal) || aantal <= 0) return fout('aantal_ongeldig', 'Het aantal moet een geheel getal groter dan 0 zijn.', 'aantal');
      if (aantal > c.aantalMax) return fout('aantal_te_groot', 'Het aantal mag hoogstens ' + c.aantalMax + ' zijn.', 'aantal');
    }
    var opm = schoonTekst(lijn.opmerking);
    if (isFormuleTekst(opm)) return fout('opmerking_formule', 'Opmerking mag niet beginnen met =, +, - of @.', 'opmerking');
    if (opm.length > c.opmerkingMax) return fout('opmerking_te_lang', 'Opmerking is te lang (hoogstens ' + c.opmerkingMax + ' tekens).', 'opmerking');
    return { ok: true, type: type };
  }

  function valideerBoeking(b, ctx, cfg) {
    var c = withDefaults(cfg);
    if (!b || typeof b !== 'object' || Array.isArray(b) || !Array.isArray(b.lijnen)) return fout('boeking_ongeldig', 'Boeking ongeldig.');
    if (typeof b.boekingsID !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(b.boekingsID)) return fout('boekingsid_ongeldig', 'BoekingsID ongeldig.');
    if (typeof b.initialen !== 'string' || !new RegExp(c.initialenPatroon).test(b.initialen)) return fout('initialen_ongeldig', 'Initialen: 2 tot 4 hoofdletters.');
    if (b.bijPallet != null && !(isGeheel(b.bijPallet) && b.bijPallet >= 1 && b.bijPallet <= 9999)) return fout('bijpallet_ongeldig', 'Bij pallet: een palletnummer van 1 tot 9999.');
    if (!b.lijnen.length) return fout('geen_lijnen', 'Er is geen enkele lijn.');
    if (b.lijnen.length > c.maxLijnen) return fout('te_veel_lijnen', 'Te veel lijnen (hoogstens ' + c.maxLijnen + ').');
    for (var i = 0; i < b.lijnen.length; i++) {
      var r = valideerLijn(b.lijnen[i], ctx, c);
      if (!r.ok) {
        var out = { ok: false, regel: r.regel, reden: 'Lijn ' + (i + 1) + ': ' + r.reden, lijn: i + 1 };
        if (r.veld) out.veld = r.veld;
        return out;
      }
    }
    return { ok: true };
  }

  /* ==================================================================
     Berekening: exact zoals de formules in Stock invoer
     ================================================================== */

  /* AT = LOWER(REGEXREPLACE(AS, "[^[:alpha:]]", "")). [:alpha:] = A-Z en a-z. */
  function soortSleutel(soort) {
    return tekst(soort).replace(/[^A-Za-z]/g, '').toLowerCase();
  }

  /* VLOOKUP(AT, $BB$104:$BC$151, 2, 0): eerste treffer, zonder hoofdletters. */
  function zoekDikte(sleutel, laminaat) {
    if (!sleutel) return { gevonden: false, dikte: null };
    var rijen = laminaat || [];
    for (var i = 0; i < rijen.length; i++) {
      var r = rijen[i];
      if (!r || r.naam === '' || r.naam == null) continue;
      if (String(r.naam).toLowerCase() === sleutel) {
        return { gevonden: true, dikte: (typeof r.dikte === 'number' && r.dikte > 0) ? r.dikte : null };
      }
    }
    return { gevonden: false, dikte: null };
  }

  /* Eén onvolledige rol: omwentelingen n en printmeters in mm. Geen afronding. */
  function rolMm(d, t, kern) {
    if (kern == null) kern = DEFAULTS.kernStraalMm;
    var n = (d * 10 / 2 - kern) / t;
    return { n: n, mm: 2 * (Math.PI * kern * n) + Math.PI * t * (n + 1) * n };
  }

  function getalTekst(x) { return String(x).replace('.', ','); }

  function bereken(lijn, ref, cfg) {
    var c = withDefaults(cfg);
    lijn = lijn || {};
    ref = ref || {};
    var product = tekst(lijn.product);
    var t = productType(product, ref.folie, c);
    var info = folieInfo(product, ref.folie);
    var afslag = info ? info.afslag : '';
    var soort = info ? info.soort : null;
    var sleutel = soortSleutel(soort);
    var dk = zoekDikte(sleutel, ref.laminaat);
    var banen = info === null ? 1
      : (info.banen === '' || info.banen == null ? 0 : (typeof info.banen === 'number' ? info.banen : null));
    var res = {
      type: t.type, eenheid: t.eenheid,
      info: { gevonden: !!info, versie: info ? info.versie : '', afslag: afslag, soort: soort, sleutel: sleutel, dikte: dk.dikte, banen: banen },
      rollen: [], totaalM: null, stuks: null, waarschuwingen: []
    };
    if (t.type !== 'folie') {
      res.stuks = typeof lijn.aantal === 'number' ? lijn.aantal : null;
      return res;
    }
    var diam = lijn.diameters || [];
    var pm = typeof lijn.printmeters === 'number' ? lijn.printmeters : null;
    var som = 0, dikteMist = false;
    diam.forEach(function (d) {
      if (d === 0) { res.rollen.push({ d: d, n: 0, mm: 0, m: 0 }); return; }   // IF(L=0,,…)
      if (dk.dikte === null) { dikteMist = true; res.rollen.push({ d: d, n: null, mm: null, m: null }); return; }
      var r = rolMm(d, dk.dikte, c.kernStraalMm);
      som += r.mm;
      res.rollen.push({ d: d, n: r.n, mm: r.mm, m: r.mm / 1000 });
    });
    if (!diam.length && pm === null) res.totaalM = null;            // K en AP leeg: AU leeg
    else if (dikteMist) res.totaalM = null;                         // de Sheet toont #N/A
    else res.totaalM = som / 1000 + (pm || 0);

    if (afslag === '' || afslag == null) res.stuks = null;
    else if (typeof afslag !== 'number' || afslag === 0) res.stuks = null;
    else if (res.totaalM === null || banen === null) res.stuks = null;
    else res.stuks = res.totaalM * 1000 / afslag * banen;

    var w = res.waarschuwingen;
    if (!info) {
      w.push({ code: 'niet_in_folie_alles', bevestig: true, tekst: 'Dit product staat niet in FOLIE ALLES. Er is geen afslag, dus geen aantal stuks.' });
    } else {
      if (afslag === '' || afslag == null) {
        w.push({ code: 'afslag_ontbreekt', bevestig: true, tekst: 'Afslag ontbreekt in FOLIE ALLES. De stuks worden niet berekend.' });
      } else if (typeof afslag !== 'number' || afslag === 0) {
        w.push({ code: 'afslag_ongeldig', bevestig: true, tekst: 'Afslag in FOLIE ALLES is geen getal: "' + tekst(afslag) + '".' });
      } else if (afslag > 0 && afslag < 1) {
        w.push({ code: 'afslag_vreemd', bevestig: true, tekst: 'Afslag is ' + getalTekst(afslag) + ' mm. Dat lijkt in meter te staan. Kijk FOLIE ALLES na.' });
      }
    }
    if (dikteMist) {
      // Zonder soort folie (bv. niet in FOLIE ALLES) geen lege aanhalingstekens tonen.
      var dikteTekst = tekst(soort) === ''
        ? 'Soort folie ontbreekt, dus geen laminaatdikte. De meters van de rollen worden niet berekend.'
        : 'Laminaatdikte voor "' + tekst(soort) + '" niet gevonden. De meters van de rollen worden niet berekend.';
      w.push({ code: 'dikte_ontbreekt', bevestig: true, tekst: dikteTekst });
    }
    if (info && (info.banen === '' || info.banen == null)) {
      w.push({ code: 'banen_leeg', bevestig: false, tekst: 'Banen ontbreekt in FOLIE ALLES. De Sheet rekent dan 0 stuks.' });
    } else if (info && banen === null) {
      w.push({ code: 'banen_ongeldig', bevestig: true, tekst: 'Banen in FOLIE ALLES is geen getal.' });
    }
    return res;
  }

  /* De waarde van de app naast de waarde die de Sheet teruggeeft. */
  function geenWaarde(v) {
    return v === null || v === undefined || v === '' || (typeof v === 'string' && v.charAt(0) === '#');
  }
  function vergelijk(app, sheet, tol) {
    if (tol == null) tol = DEFAULTS.afwijkingMax;
    var a = geenWaarde(app), b = geenWaarde(sheet), gelijk;
    if (a && b) gelijk = true;
    else if (a || b) gelijk = false;
    else if (typeof app === 'number' && typeof sheet === 'number') {
      gelijk = sheet === 0 ? Math.abs(app) < 1e-6 : Math.abs(app - sheet) / Math.abs(sheet) <= tol;
    } else gelijk = String(app) === String(sheet);
    return { gelijk: gelijk, app: app, sheet: sheet };
  }

  /* ==================================================================
     Palletnummer en SSCC
     ================================================================== */

  /* GS1-controlecijfer (modulo 10). Vanaf rechts wegen de cijfers 3, 1, 3, 1, ... */
  function gs1CheckDigit(s17) {
    s17 = tekst(s17);
    var sum = 0, weight = 3;
    for (var i = s17.length - 1; i >= 0; i--) {
      sum += (s17.charCodeAt(i) - 48) * weight;
      weight = weight === 3 ? 1 : 3;
    }
    return (10 - (sum % 10)) % 10;
  }

  function isGeldigeSscc(s) {
    s = tekst(s);
    if (!/^[0-9]{18}$/.test(s)) return false;
    return gs1CheckDigit(s.slice(0, 17)) === s.charCodeAt(17) - 48;
  }

  /* SSCC = prefix + volgnummer met 5 cijfers + controlecijfer. */
  function ssccVanVolgnummer(volg, cfg) {
    var c = withDefaults(cfg);
    if (!isGeheel(volg) || volg < 1 || volg > 99999) throw new Error('Volgnummer moet een geheel getal van 1 tot 99999 zijn.');
    var s = String(volg);
    while (s.length < 5) s = '0' + s;
    var s17 = c.ssccPrefix + s;
    return s17 + gs1CheckDigit(s17);
  }

  function volgnummerVanSscc(sscc, cfg) {
    var c = withDefaults(cfg), s = tekst(sscc);
    if (!isGeldigeSscc(s) || s.indexOf(c.ssccPrefix) !== 0) return null;
    return Number(s.slice(c.ssccPrefix.length, 17));
  }

  /* Pal NR = de laatste vier cijfers van het volgnummer (cijfers 14–17 van de SSCC). */
  function palNrVanVolgnummer(volg) { return volg % 10000; }

  /* De reeks = het eerste cijfer van het volgnummer. */
  function reeksVanVolgnummer(volg) { return Math.floor(volg / 10000); }

  /* Het volgende volgnummer. x0000 (Pal NR 0) wordt altijd overgeslagen. */
  function volgendVolgnummer(max) {
    var n = (isGeheel(max) && max >= 0 ? max : 0) + 1;
    if (n % 10000 === 0) n = n + 1;
    if (n > 99999) return null;
    return n;
  }

  /* Een boekingsID: tijd in base 36 + "-" + 8 willekeurige tekens. */
  function nieuwBoekingsID(nu, rnd) {
    if (typeof rnd !== 'function') throw new Error('nieuwBoekingsID heeft een functie voor willekeurige bytes nodig.');
    var alfabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var tijd = Math.max(0, Math.floor(Number(nu) || 0)).toString(36);
    var bytes = rnd(8), staart = '';
    for (var i = 0; i < 8; i++) staart += alfabet.charAt((bytes[i] & 255) % 36);
    return tijd + '-' + staart;
  }

  /* ==================================================================
     "Folie niet gebruikt": het voorstel uit de verversing
     ================================================================== */
  function voorstelNietGebruikt(product, kaart) {
    if (typeof product !== 'string') return null;
    var key = product.toLowerCase();
    if (!heeft(kaart, key)) return null;
    var e = kaart[key];
    if (!e || typeof e !== 'object') return null;
    var kTekst = tekst(e.K);
    var p = parseDiameters(kTekst);
    return {
      pal: e.pal,
      palTekst: padPal(e.pal),
      datum: e.datum,
      diameters: p.ok ? p.diameters : [],
      printmeters: typeof e.AP === 'number' && e.AP > 0 ? e.AP : null,
      kTekst: kTekst,
      rij: e.rij,
      parseFout: !p.ok
    };
  }

  /* ==================================================================
     Voorgestelde pallet: een pallet in stock waar de nieuwe lijnen bij kunnen
     ================================================================== */

  /* "FO KLANT - 100MM Product" -> { klant: 'KLANT', breedte: 100 }. Geen patroon -> null.
     KLANT = tussen het prefix (2 hoofdletters) en de eerste " - "; breedte = het getal met "mm" meteen daarna.
     Alleen meteen na " - ": zo telt "247x122x136mm" (afmeting van een doos) niet als breedte. */
  // Klant = het stuk tussen de prefix en de eerste " - " (hoofdletters genegeerd); null zonder dat patroon.
  function klantVan(naam) {
    var m = /^[A-Z]{2}[ -](.+?) - /.exec(tekst(naam).replace(/\s+/g, ' ').trim());
    return m && m[1].trim() ? m[1].trim().toUpperCase() : null;
  }
  function klantBreedte(naam) {
    var m = /^[A-Z]{2}[ -](.+?) - (.*)$/.exec(tekst(naam).replace(/\s+/g, ' ').trim());
    var x = m && /^(\d+(?:[.,]\d+)?) ?mm/i.exec(m[2]);
    if (!x || !m[1].trim()) return null;
    return { klant: m[1].trim().toUpperCase(), breedte: Number(x[1].replace(',', '.')) };
  }

  /* Tot max pallets uit de stocklijst ([{pal, rij, producten}]): eerst zelfde product,
     dan zelfde klant + breedte, dan zelfde klant; binnen elke groep de nieuwste (hoogste rij) eerst. */
  function palletVoorstellen(product, stock, max) {
    // Zonder hoofdletters, zoals de opzoekingen in de Sheet: oudere rijen in Stock invoer hebben soms andere hoofdletters dan Odoo.
    var eigen = klantBreedte(product), klant = klantVan(product), klein = tekst(product).toLowerCase(), exact = [], gelijk = [], zelfdeKlant = [];
    (Array.isArray(stock) ? stock : []).filter(function (p) { return p && isGeheel(p.pal) && Array.isArray(p.producten); })
      .sort(function (a, b) { return (b.rij || 0) - (a.rij || 0); })
      .forEach(function (p) {
        if (p.producten.some(function (x) { return tekst(x).toLowerCase() === klein; })) { exact.push({ pal: p.pal, reden: 'zelfde product', product: product }); return; }
        if (!klant) return;
        if (eigen) for (var i = 0; i < p.producten.length; i++) {
          var k = klantBreedte(p.producten[i]);
          if (k && k.klant === eigen.klant && k.breedte === eigen.breedte) {
            gelijk.push({ pal: p.pal, reden: 'zelfde klant + ' + getalTekst(k.breedte) + ' mm', product: p.producten[i] });
            return;
          }
        }
        for (var j = 0; j < p.producten.length; j++) {
          if (klantVan(p.producten[j]) === klant) { zelfdeKlant.push({ pal: p.pal, reden: 'zelfde klant', product: p.producten[j] }); return; }
        }
      });
    return exact.concat(gelijk, zelfdeKlant).slice(0, max || 3);
  }

  /* Is versie v minstens min? Per getal: '1.10.0' is nieuwer dan '1.2.0'. */
  function versieMinstens(v, min) {
    var a = tekst(v).split('.'), b = tekst(min).split('.');
    for (var i = 0; i < Math.max(a.length, b.length); i++) {
      var x = parseInt(a[i], 10) || 0, y = parseInt(b[i], 10) || 0;
      if (x !== y) return x > y;
    }
    return true;
  }

  /* ==================================================================
     Wachtrij voor boekingen
     ================================================================== */
  // Codes waarbij het script zeker niets schreef met DEZE poging.
  var DEFINITIEF = { unauthorized: 1, niet_ingesteld: 1, badsheet: 1, badheader: 1, nummers_op: 1, geen_sjabloonrij: 1, badaction: 1, badrequest: 1, geweigerd: 1,
    pallet_niet_in_stock: 1, pallet_sscc_onbekend: 1 };
  // Codes die het script pas geeft ná de herkenning van de boekingsID: de boeking staat zeker niet in de Sheet.
  var NA_HERKENNING = { geweigerd: 1, nummers_op: 1, geen_sjabloonrij: 1, pallet_niet_in_stock: 1, pallet_sscc_onbekend: 1 };

  // Wachttijd na de n-de mislukte poging: min, 2×min, 4×min, … tot max.
  function wachttijd(pogingen, minMs, maxMs) {
    var n = Math.max(1, Math.floor(Number(pogingen) || 1));
    return Math.min(minMs * Math.pow(2, Math.min(n - 1, 30)), maxMs);
  }

  // Wat de wachtrij doet met het antwoord op een poging.
  // misschienVoor: kwam een vorige poging misschien al aan?
  // soort: 'geboekt', 'fout' (stopt, rood) of 'opnieuw' (later opnieuw, zelfde boekingsID).
  function uitkomstBoeking(res, misschienVoor) {
    if (res && res.ok === true && res.palNr != null) return { soort: 'geboekt', code: 'ok', misschienGeboekt: true };
    var code = String((res && (res.code || res.error)) || 'server');
    if (NA_HERKENNING[code]) return { soort: 'fout', code: code, misschienGeboekt: false };
    // Deze poging schreef niets, maar een vorige onzekere poging kan wel aangekomen zijn.
    if (DEFINITIEF[code]) return { soort: 'fout', code: code, misschienGeboekt: !!misschienVoor };
    return { soort: 'opnieuw', code: code, misschienGeboekt: true };   // timeout, netwerk, server, bezig
  }

  // Boeking uit versie 1.0.x die nog verstuurd moest worden: naar de wachtrij. null = niets te doen.
  function migreerBoeking(b) {
    if (!b || typeof b !== 'object') return null;
    var s = b.status;
    if (!s || s === 'opbouw' || s === 'wacht' || s === 'fout') return null;
    var out = JSON.parse(JSON.stringify(b));
    if (s !== 'klaar' && s !== 'verzonden' && s !== 'boek' && s !== 'geweigerd') {
      // Onbekende status (geen broncode van 1.0.x om na te kijken): zichtbaar in het rood en vergrendeld, nooit stil laten liggen.
      out.status = 'fout'; out.misschienGeboekt = true; out.concept = null; out.volgendePoging = 0;
      out.laatsteFout = { code: 'onbekend', reden: 'Boeking uit een oudere versie (status "' + s + '"). Misschien al geboekt: kijk de Sheet na' };
      out.ingediend = b.ingediend || b.gewijzigd || b.aangemaakt || 0;
      return out;
    }
    var defKlaar = s === 'klaar' && b.laatsteFout && DEFINITIEF[b.laatsteFout.code];
    out.status = s === 'geweigerd' || defKlaar ? 'fout' : 'wacht';
    out.misschienGeboekt = s === 'verzonden' || s === 'boek' || (s !== 'geweigerd' && !!b.misschienGeboekt);
    if (out.status === 'wacht') out.laatsteFout = null;
    out.ingediend = b.ingediend || b.gewijzigd || b.aangemaakt || 0;
    out.concept = null;
    out.volgendePoging = 0;
    return out;
  }

  return {
    DEFAULTS: DEFAULTS,
    DEFINITIEF: DEFINITIEF, NA_HERKENNING: NA_HERKENNING,
    wachttijd: wachttijd, uitkomstBoeking: uitkomstBoeking, migreerBoeking: migreerBoeking,
    klantVan: klantVan, klantBreedte: klantBreedte, palletVoorstellen: palletVoorstellen, versieMinstens: versieMinstens,
    fold: fold, schoonTekst: schoonTekst, isFormuleTekst: isFormuleTekst,
    bereidProductenVoor: bereidProductenVoor, zoekProducten: zoekProducten, markeer: markeer,
    isStale: isStale, padPal: padPal,
    prefixVan: prefixVan, folieInfo: folieInfo, productType: productType,
    parseGetal: parseGetal, parseDiameters: parseDiameters, rijenPm: rijenPm, pmRijen: pmRijen,
    rondDiameter: rondDiameter, formatDiameterTekst: formatDiameterTekst, formatK: formatK,
    splitsLijn: splitsLijn, payloadLijn: payloadLijn,
    valideerLijn: valideerLijn, valideerBoeking: valideerBoeking,
    soortSleutel: soortSleutel, zoekDikte: zoekDikte, rolMm: rolMm, bereken: bereken, vergelijk: vergelijk,
    gs1CheckDigit: gs1CheckDigit, isGeldigeSscc: isGeldigeSscc,
    ssccVanVolgnummer: ssccVanVolgnummer, volgnummerVanSscc: volgnummerVanSscc,
    palNrVanVolgnummer: palNrVanVolgnummer, reeksVanVolgnummer: reeksVanVolgnummer,
    volgendVolgnummer: volgendVolgnummer, nieuwBoekingsID: nieuwBoekingsID,
    voorstelNietGebruikt: voorstelNietGebruikt
  };
});
