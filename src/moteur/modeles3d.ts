/**
 * Les modèles 3D d'un PDF : recherche, fichier U3D ou PRC, vue choisie par l'auteur, insertion d'une annotation 3D avec
 * son image d'aperçu, retrait. Comme pdf3d.py de PDF Toolkit 2 (Windows).
 *
 * Ce que l'on trouve dans un PDF 3D :
 * - une annotation /3D (PDF 1.6) dont l'entrée /3DD est un flux /U3D ou /PRC (ou une référence /3DRef vers lui) ;
 * - une annotation /RichMedia (Acrobat 9, paquet LaTeX media9) dont les « assets » sont des fichiers .u3d ou .prc.
 */
import * as mupdf from "mupdf";
import { estPrc, estU3d, type Vue3D } from "./u3d";

export interface InfoModele3D {
  page: number;
  /** Emplacement, en points de la page affichée. */
  rect: [number, number, number, number];
  /** Numéro de l'objet PDF de l'annotation. */
  annot: number;
  /** Numéro de l'objet PDF du fichier 3D. */
  flux: number;
  format: "U3D" | "PRC";
  nom: string;
  taille: number;
  type: "3D" | "RichMedia";
}

/** obj[chemin…] (références suivies), ou null dès qu'une étape manque. */
function cle(obj: mupdf.PDFObject | null, ...chemin: (string | number)[]): mupdf.PDFObject | null {
  let o = obj;
  for (const c of chemin) {
    if (!o) return null;
    const r = o.resolve();
    if (typeof c === "number" ? !r.isArray() || c >= r.length : !r.isDictionary()) return null;
    o = r.get(c);
    if (o.isNull()) return null;
  }
  return o;
}

const numero = (o: mupdf.PDFObject | null) => (o && o.isIndirect() ? o.asIndirect() : 0);
const nomDe = (o: mupdf.PDFObject | null) => (o && o.resolve().isName() ? o.resolve().asName() : "");

function texte(o: mupdf.PDFObject | null): string {
  if (!o) return "";
  const r = o.resolve();
  return r.isString() ? r.asString() : r.isName() ? r.asName() : "";
}

function elements(o: mupdf.PDFObject | null): mupdf.PDFObject[] {
  const r = o?.resolve();
  if (!r || !r.isArray()) return [];
  return Array.from({ length: r.length }, (_, i) => r.get(i));
}

/** Couples (nom, spécification de fichier) d'un arbre de noms (/Names, /Kids). */
function nomsDeArbre(arbre: mupdf.PDFObject | null, profondeur = 0): [string, mupdf.PDFObject][] {
  if (!arbre || profondeur > 16) return [];
  const r: [string, mupdf.PDFObject][] = [];
  const noms = elements(cle(arbre, "Names"));
  for (let i = 0; i + 1 < noms.length; i += 2) r.push([texte(noms[i]), noms[i + 1]]);
  for (const enfant of elements(cle(arbre, "Kids"))) r.push(...nomsDeArbre(enfant, profondeur + 1));
  return r;
}

/** Fichiers 3D possibles d'une annotation : (flux, nom). */
function candidats(annot: mupdf.PDFObject): { type: "3D" | "RichMedia"; liste: [mupdf.PDFObject, string][] } | null {
  const type = nomDe(cle(annot, "Subtype"));
  if (type === "3D") {
    let flux = cle(annot, "3DD");
    if (flux && nomDe(cle(flux, "Type")) === "3DRef") flux = cle(flux, "3DD");
    // Un flux se reconnaît sur la référence à l'objet (isStream), pas sur l'objet résolu.
    return { type, liste: flux && flux.isStream() ? [[flux, texte(cle(annot, "Contents"))]] : [] };
  }
  if (type === "RichMedia") {
    // Les fichiers utilisés par une configuration 3D, et ceux dont le nom l'indique.
    const de3D = new Set<number>();
    for (const conf of elements(cle(annot, "RichMediaContent", "Configurations"))) {
      if (nomDe(cle(conf, "Subtype")) !== "3D") continue;
      for (const instance of elements(cle(conf, "Instances"))) de3D.add(numero(cle(instance, "Asset")));
    }
    const liste: [mupdf.PDFObject, string][] = [];
    for (const [nom, spec] of nomsDeArbre(cle(annot, "RichMediaContent", "Assets"))) {
      if (!(de3D.has(numero(spec)) || /\.(u3d|prc)$/i.test(nom))) continue;
      const flux = cle(spec, "EF", "F");
      if (flux && flux.isStream()) liste.push([flux, nom]);
    }
    return { type, liste };
  }
  return null;
}

/** Les modèles 3D du document (ou des pages données). */
export function modeles3d(doc: mupdf.PDFDocument, pages?: number[]): InfoModele3D[] {
  const r: InfoModele3D[] = [];
  const liste = pages ?? Array.from({ length: doc.countPages() }, (_, i) => i);
  for (const p of liste) {
    let page: mupdf.PDFPage | null = null;
    for (const annot of elements(cle(doc.findPage(p), "Annots"))) {
      const c = candidats(annot);
      if (!c) continue;
      for (const [flux, nom] of c.liste) {
        const tampon = flux.readStream();
        const octets = tampon.asUint8Array();
        const format = estU3d(octets) ? "U3D" : estPrc(octets) ? "PRC" : null;
        const taille = octets.length;
        tampon.destroy();
        const coins = elements(cle(annot, "Rect")).map((n) => (n.resolve().isNumber() ? n.resolve().asNumber() : NaN));
        if (!format || coins.length < 4 || !coins.every(Number.isFinite)) continue;
        page ??= doc.loadPage(p);
        const [x0, y0, x1, y1] = mupdf.Rect.transform(coins.slice(0, 4) as mupdf.Rect, page.getTransform());
        r.push({
          page: p, rect: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)], annot: numero(annot),
          flux: numero(flux), format, nom: nom || `modèle ${r.length + 1}`, taille, type: c.type,
        });
      }
    }
  }
  return r;
}

/** Le fichier U3D ou PRC d'un modèle. */
export function donneesModele(doc: mupdf.PDFDocument, flux: number): Uint8Array {
  const objet = doc.newIndirect(flux);
  if (!objet.isStream()) throw new Error("Ce modèle 3D n’existe plus.");
  const tampon = objet.readStream();
  try {
    return tampon.asUint8Array().slice();
  } finally {
    tampon.destroy();
  }
}

function lireVue(v: mupdf.PDFObject | null): Vue3D | null {
  if (!v || !v.resolve().isDictionary() || nomDe(cle(v, "MS")) === "U3D") return null;
  const c2w = elements(cle(v, "C2W")).map((n) => (n.resolve().isNumber() ? n.resolve().asNumber() : NaN));
  if (c2w.length !== 12 || !c2w.every(Number.isFinite)) return null;
  const co = cle(v, "CO"), fov = cle(v, "P", "FOV");
  return {
    c2w,
    distance: co && co.resolve().isNumber() ? co.resolve().asNumber() : null,
    fov: nomDe(cle(v, "P", "Subtype")) === "O" ? null : fov && fov.resolve().isNumber() ? fov.resolve().asNumber() : 30,
  };
}

/** Vue par défaut choisie par l'auteur du PDF (caméra), ou null si elle n'est pas lisible. */
export function vueParDefaut(doc: mupdf.PDFDocument, modele: InfoModele3D): Vue3D | null {
  try {
    const annot = doc.newIndirect(modele.annot);
    if (modele.type === "3D") {
      const choix = cle(annot, "3DV");
      const flux = doc.newIndirect(modele.flux);
      const vues = elements(cle(flux, "VA"));
      const parIndex = (i: number) => lireVue(vues[Math.min(Math.max(i, 0), vues.length - 1)] ?? null);
      const parNom = (nom: string) => lireVue(vues.find((v) => texte(cle(v, "IN")) === nom) ?? null);
      const r = choix?.resolve();
      if (r?.isDictionary()) return lireVue(r);
      if (r?.isInteger()) return parIndex(r.asNumber());
      if (r?.isString()) return parNom(r.asString());
      if (r?.isName() && r.asName() === "F") return parIndex(0);
      if (r?.isName() && r.asName() === "L") return parIndex(vues.length - 1);
      const dv = cle(flux, "DV")?.resolve();
      if (dv?.isDictionary()) return lireVue(dv);
      if (dv?.isInteger()) return parIndex(dv.asNumber());
      if (dv?.isString()) return parNom(dv.asString());
      return parIndex(0);
    }
    return lireVue(cle(annot, "RichMediaSettings", "Activation", "View")) ?? lireVue(elements(cle(annot, "RichMediaContent", "Views"))[0] ?? null);
  } catch {
    return null;
  }
}

/**
 * Ajoute une annotation 3D (PDF 1.6) à la page, à l'emplacement donné en points de la page affichée. apercu : image
 * PNG affichée tant que le modèle n'est pas activé, et par les lecteurs sans 3D. vue : caméra par défaut, ou null (le
 * lecteur cadre alors le modèle lui-même).
 */
export function insererModele(doc: mupdf.PDFDocument, numeroPage: number, rect: [number, number, number, number], donnees: Uint8Array,
  format: "U3D" | "PRC", apercu: Uint8Array, vue: Vue3D | null, nom: string) {
  const page = doc.loadPage(numeroPage);
  const annot = page.createAnnotation("3D");
  annot.setRect(rect);
  annot.setContents(nom);
  const objet = annot.getObject();
  const coins = elements(cle(objet, "Rect")).map((n) => n.resolve().asNumber());
  const l = Math.abs(coins[2] - coins[0]), h = Math.abs(coins[3] - coins[1]);
  const image = doc.addImage(new mupdf.Image(apercu));
  const forme = doc.addStream(`q ${l.toFixed(3)} 0 0 ${h.toFixed(3)} 0 0 cm /Im0 Do Q`,
    { Type: "XObject", Subtype: "Form", BBox: [0, 0, l, h], Resources: { XObject: { Im0: image } } });
  const dico: Record<string, unknown> = { Type: "3D", Subtype: format };
  if (vue) {
    dico.VA = [{
      Type: "3DView", XN: "(Vue par défaut)", IN: "(Vue par défaut)", MS: "M", C2W: vue.c2w, CO: vue.distance ?? 0,
      P: { Subtype: "P", FOV: 30, PS: "Min" }, LS: { Type: "3DLightingScheme", Subtype: "CAD" },
      BG: { Type: "3DBG", Subtype: "SC", CS: "DeviceRGB", C: [1, 1, 1] },
    }];
    dico.DV = 0;
  }
  objet.put("3DD", doc.addStream(donnees, dico));
  if (vue) objet.put("3DV", "D");
  objet.put("3DA", { A: "PO", D: "PC" }); // activé à l'ouverture de la page, désactivé à sa fermeture
  objet.put("AP", { N: forme });
  objet.put("BS", { W: 0 });
  objet.delete("C");
  // Les annotations 3D sont du PDF 1.6 : la version du catalogue l'emporte sur celle de l'en-tête.
  if (doc.getVersion() < 16) doc.getTrailer().get("Root").put("Version", "1.7");
}

/** Retire l'annotation d'un modèle de sa page (les objets devenus inutiles partent à l'enregistrement). */
export function retirerModele(doc: mupdf.PDFDocument, numeroPage: number, annot: number) {
  const page = doc.loadPage(numeroPage);
  const a = page.getAnnotations().find((x) => numero(x.getObject()) === annot);
  if (!a) throw new Error("Ce modèle 3D n’existe plus.");
  page.deleteAnnotation(a);
  page.update();
}
