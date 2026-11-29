/**
 * Les modèles 3D : affichage en relief (dessin sur un canevas, du plus loin au plus proche, comme Model3DView sur PC),
 * fenêtre « Modèles 3D du document » (téléchargement du fichier ou en OBJ, retrait) et insertion d'un modèle U3D, PRC,
 * OBJ ou STL dans une page.
 */
import type { Application } from "./app";
import { appel } from "./moteur";
import { choisirFichiers, confirmer, el, fenetre, informer, lire, pluriel, tailleLisible, telecharger } from "./dom";
import { icone } from "./icones";
import { placerObjet } from "./outils";
import {
  bornes, cameraPour, ecrireObj, ecrireU3d, estPrc, estU3d, lireObj, lireStl, lireU3d, nombreTriangles, type Modele3D, type Point3, type Vue3D,
} from "../moteur/u3d";
import { zip } from "../moteur/zip";
import type { InfoModele3D } from "../moteur/modeles3d";

export const TYPES_3D = ".u3d,.prc,.obj,.stl,.mtl";
export const estFichier3d = (f: File) => /\.(u3d|prc|obj|stl)$/i.test(f.name);
/** Au-delà, un modèle est dessiné simplifié pendant qu'il tourne, puis en entier dès que le pointeur s'arrête. */
const FACES_INTERACTION = 12000;
/** Au-delà, même immobile, un modèle est affiché simplifié (un dessin complet prendrait plusieurs secondes) ; les
 * téléchargements gardent tous ses triangles. */
const FACES_MAX = 150000;

/**
 * Maillage allégé à cible triangles au plus : les sommets proches sont fusionnés sur une grille de plus en plus
 * grossière (regroupement de sommets). La forme reste pleine, sans trous. faces : i, j, k, r, g, b, a par triangle.
 */
function regrouper(sommets: Point3[], faces: number[], cible: number): { sommets: Point3[]; faces: number[] } {
  if (faces.length / 7 <= cible) return { sommets, faces };
  // Boucle, et non Math.min(...sommets) : au-delà de 100 000 sommets environ, l'appel dépasse la pile.
  const bas = [Infinity, Infinity, Infinity], haut = [-Infinity, -Infinity, -Infinity];
  for (const v of sommets) for (let k = 0; k < 3; k++) {
    if (v[k] < bas[k]) bas[k] = v[k];
    if (v[k] > haut[k]) haut[k] = v[k];
  }
  const etendue = Math.max(haut[0] - bas[0], haut[1] - bas[1], haut[2] - bas[2]) || 1;
  let sommes: number[][] = [], gardees = new Map<string, number[]>();
  for (const cellules of [160, 112, 80, 56, 40, 28, 20, 14, 10]) {
    const taille = etendue / cellules;
    const index = new Map<string, number>();
    sommes = [];
    const renvoi = sommets.map(([x, y, z]) => {
      const cle = `${Math.floor((x - bas[0]) / taille)},${Math.floor((y - bas[1]) / taille)},${Math.floor((z - bas[2]) / taille)}`;
      let n = index.get(cle);
      if (n === undefined) {
        n = sommes.length;
        index.set(cle, n);
        sommes.push([0, 0, 0, 0]);
      }
      const t = sommes[n];
      t[0] += x;
      t[1] += y;
      t[2] += z;
      t[3]++;
      return n;
    });
    gardees = new Map();
    for (let f = 0; f < faces.length; f += 7) {
      const a = renvoi[faces[f]], b = renvoi[faces[f + 1]], c = renvoi[faces[f + 2]];
      if (a === b || b === c || a === c) continue;
      const cle = [a, b, c].sort((x, y) => x - y).join();
      if (!gardees.has(cle)) gardees.set(cle, [a, b, c, faces[f + 3], faces[f + 4], faces[f + 5], faces[f + 6]]);
    }
    if (gardees.size <= cible) break;
  }
  const r: number[] = [];
  for (const face of gardees.values()) for (const v of face) r.push(v);
  return { sommets: sommes.map((t) => [t[0] / t[3], t[1] / t[3], t[2] / t[3]] as Point3), faces: r };
}
const AIDE = "Glisser : tourner · Maj + glisser ou clic droit : déplacer · Molette ou deux doigts : zoomer · Double-clic : vue d’origine";

/* --- Affichage en relief ------------------------------------------------------------------------------------------- */

interface Camera {
  gauche: Point3;
  haut: Point3;
  visee: Point3;
  cible: Point3;
  distance: number;
  fov: number | null;
  rayon: number;
}

const normer = (v: Point3): Point3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const vectoriel = (a: Point3, b: Point3): Point3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Rotation du vecteur v autour de l'axe unitaire axe (formule de Rodrigues). */
function tourner(v: Point3, axe: Point3, angle: number): Point3 {
  const c = Math.cos(angle), s = Math.sin(angle);
  const d = (v[0] * axe[0] + v[1] * axe[1] + v[2] * axe[2]) * (1 - c);
  const x = vectoriel(axe, v);
  return [v[0] * c + x[0] * s + axe[0] * d, v[1] * c + x[1] * s + axe[1] * d, v[2] * c + x[2] * s + axe[2] * d];
}

/**
 * Un modèle 3D dessiné sur un canevas, vu depuis la caméra choisie par l'auteur du PDF quand elle est connue. Glisser
 * pour tourner autour du centre, Maj + glisser (ou clic droit) pour déplacer, molette ou deux doigts pour zoomer,
 * double-clic pour revenir à la vue d'origine.
 */
export class Visionneuse3D {
  readonly canvas: HTMLCanvasElement;
  private sommets: Point3[] = [];
  /** Par triangle : i, j, k, r, g, b, a. */
  private faces: number[] = [];
  private origine: Camera | null = null;
  private camera: Camera | null = null;
  private image: CanvasImageSource | null = null;
  private demande = 0;
  /** Version allégée dessinée pendant la rotation d'un gros modèle (calculée au premier glissement). */
  private simplifiee: { sommets: Point3[]; faces: number[] } | null = null;
  private interaction = false;
  /** Modèle trop gros, affiché simplifié même immobile. */
  plafonne = false;
  private minuterie = 0;

  constructor(canvas?: HTMLCanvasElement) {
    this.canvas = canvas ?? el("canvas");
  }

  /** Le modèle à montrer (null : rien, ou l'image donnée, par exemple l'aperçu d'un modèle PRC). */
  definir(modele: Modele3D | null, vue: Vue3D | null, image: CanvasImageSource | null = null) {
    this.sommets = [];
    this.faces = [];
    this.image = image;
    this.simplifiee = null;
    this.plafonne = false;
    this.origine = null;
    if (modele && modele.pieces.length) {
      for (const p of modele.pieces) {
        const decalage = this.sommets.length;
        for (const v of p.sommets) this.sommets.push(v); // pas push(...sommets) : la pile déborde sur un gros modèle
        p.triangles.forEach(([i, j, k], f) => this.faces.push(i + decalage, j + decalage, k + decalage, ...p.couleurs[f]));
      }
      this.decouper(modele);
      if (this.faces.length / 7 > FACES_MAX) {
        ({ sommets: this.sommets, faces: this.faces } = regrouper(this.sommets, this.faces, FACES_MAX));
        this.plafonne = true;
      }
      this.origine = this.cameraDOrigine(modele, vue);
    }
    this.reinitialiser();
  }

  /**
   * Découpe les grands triangles en quatre, jusqu'à 1/16 de la taille du modèle : le dessin du plus loin au plus proche
   * se trompe beaucoup moins quand un petit objet traverse une grande face (pastilles d'un dé).
   */
  private decouper(modele: Modele3D, budget = 40000) {
    const [bas, haut] = bornes(modele);
    const limite = (Math.hypot(haut[0] - bas[0], haut[1] - bas[1], haut[2] - bas[2]) / 16) ** 2;
    const s = this.sommets;
    const attente: number[][] = [];
    for (let f = 0; f < this.faces.length; f += 7) attente.push(this.faces.slice(f, f + 7));
    const resultat: number[] = [];
    let n = 0;
    const d2 = (a: Point3, b: Point3) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
    const milieu = (a: Point3, b: Point3): Point3 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    while (attente.length) {
      const face = attente.pop()!;
      const [i, j, k] = face;
      const a = s[i], b = s[j], c = s[k];
      if (Math.max(d2(a, b), d2(b, c), d2(c, a)) <= limite || n + attente.length + 3 > budget) {
        resultat.push(...face);
        n++;
        continue;
      }
      const ab = s.length, bc = ab + 1, ca = ab + 2;
      s.push(milieu(a, b), milieu(b, c), milieu(c, a));
      const couleur = face.slice(3);
      attente.push([i, ab, ca, ...couleur], [ab, j, bc, ...couleur], [ca, bc, k, ...couleur], [ab, bc, ca, ...couleur]);
    }
    this.faces = resultat;
  }

  private cameraDOrigine(modele: Modele3D, vue: Vue3D | null): Camera {
    const [bas, haut] = bornes(modele);
    const centre: Point3 = [(bas[0] + haut[0]) / 2, (bas[1] + haut[1]) / 2, (bas[2] + haut[2]) / 2];
    const rayon = Math.max(1e-9, Math.hypot(haut[0] - bas[0], haut[1] - bas[1], haut[2] - bas[2]) / 2);
    const v = vue ?? cameraPour(modele);
    const visee = normer(v.c2w.slice(6, 9) as Point3);
    const h0 = normer(v.c2w.slice(3, 6) as Point3);
    const p = h0[0] * visee[0] + h0[1] * visee[1] + h0[2] * visee[2];
    const hautV = normer([h0[0] - p * visee[0], h0[1] - p * visee[1], h0[2] - p * visee[2]]);
    const position = v.c2w.slice(9, 12) as Point3;
    let distance = v.distance ?? 0;
    if (!(distance > 0)) { // centre de rotation : le point de l'axe de visée le plus proche du centre du modèle
      distance = Math.max(rayon * 0.1, (centre[0] - position[0]) * visee[0] + (centre[1] - position[1]) * visee[1] + (centre[2] - position[2]) * visee[2]);
    }
    return {
      gauche: vectoriel(hautV, visee), haut: hautV, visee, distance, fov: v.fov, rayon,
      cible: [position[0] + distance * visee[0], position[1] + distance * visee[1], position[2] + distance * visee[2]],
    };
  }

  reinitialiser() {
    this.camera = this.origine ? { ...this.origine } : null;
    this.redessiner();
  }

  get nombreFaces(): number {
    return this.faces.length / 7;
  }

  get affichable(): boolean {
    return this.origine !== null;
  }

  /** Redessine au prochain affichage (une fois par image, même pendant un glissement rapide). */
  redessiner() {
    if (this.demande) return;
    this.demande = requestAnimationFrame(() => {
      this.demande = 0;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const l = Math.max(1, Math.round(this.canvas.clientWidth * ratio)), h = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
      if (this.canvas.width !== l || this.canvas.height !== h) Object.assign(this.canvas, { width: l, height: h });
      const ctx = this.canvas.getContext("2d")!;
      ctx.clearRect(0, 0, l, h);
      this.dessiner(ctx, l, h, this.interaction);
    });
  }

  /** Une image du modèle sur fond blanc, à la taille donnée (aperçu posé dans la page du PDF). */
  rendu(largeur: number, hauteur: number): HTMLCanvasElement {
    const c = el("canvas", { width: largeur, height: hauteur });
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, largeur, hauteur);
    this.dessiner(ctx, largeur, hauteur);
    return c;
  }

  /**
   * Version allégée d'un gros modèle : les sommets proches sont fusionnés sur une grille de plus en plus grossière,
   * jusqu'à FACES_INTERACTION triangles. La forme reste pleine, sans trous (regroupement de sommets).
   */
  private versionSimplifiee(): { sommets: Point3[]; faces: number[] } {
    this.simplifiee ??= regrouper(this.sommets, this.faces, FACES_INTERACTION);
    return this.simplifiee;
  }

  private dessiner(ctx: CanvasRenderingContext2D, largeur: number, hauteur: number, simplifie = false) {
    const cam = this.camera;
    if (!cam || !this.origine) {
      if (this.image) {
        const iw = (this.image as HTMLCanvasElement).width, ih = (this.image as HTMLCanvasElement).height;
        const k = Math.min((largeur * 0.94) / iw, (hauteur * 0.94) / ih);
        ctx.drawImage(this.image, (largeur - iw * k) / 2, (hauteur - ih * k) / 2, iw * k, ih * k);
      }
      return;
    }
    const [lx, ly, lz] = cam.gauche, [ux, uy, uz] = cam.haut, [fx, fy, fz] = cam.visee;
    const px = cam.cible[0] - cam.distance * fx, py = cam.cible[1] - cam.distance * fy, pz = cam.cible[2] - cam.distance * fz;
    const ox = largeur / 2, oy = hauteur / 2, demi = Math.min(largeur, hauteur) / 2;
    const perspective = !!cam.fov;
    const focale = perspective
      ? demi / Math.tan((Math.max(1, Math.min(170, cam.fov!)) * Math.PI) / 360)
      : ((demi * 0.9) / cam.rayon) * (this.origine.distance / cam.distance);
    const proche = cam.rayon * 1e-3;
    const { sommets, faces } = simplifie ? this.versionSimplifiee() : { sommets: this.sommets, faces: this.faces };
    const n = sommets.length;
    const ecran = new Float64Array(2 * n), repere = new Float64Array(3 * n), cache = new Uint8Array(n);
    sommets.forEach(([x, y, z], i) => {
      const dx = x - px, dy = y - py, dz = z - pz;
      const cx = dx * lx + dy * ly + dz * lz, cy = dx * ux + dy * uy + dz * uz, cz = dx * fx + dy * fy + dz * fz;
      repere[3 * i] = cx;
      repere[3 * i + 1] = cy;
      repere[3 * i + 2] = cz;
      if (perspective && cz < proche) {
        cache[i] = 1;
        return;
      }
      const k = perspective ? focale / cz : focale;
      ecran[2 * i] = ox - cx * k;
      ecran[2 * i + 1] = oy - cy * k;
    });
    const lumiere = normer([0.35, 0.55, -1]); // dans le repère de la caméra : en haut à gauche, devant
    const f = faces, nf = f.length / 7;
    const profondeur = new Float64Array(nf), teinte = new Float64Array(nf);
    const ordre: number[] = [];
    for (let t = 0; t < nf; t++) {
      const i = f[7 * t], j = f[7 * t + 1], k = f[7 * t + 2];
      if (cache[i] || cache[j] || cache[k]) continue;
      const ax = repere[3 * j] - repere[3 * i], ay = repere[3 * j + 1] - repere[3 * i + 1], az = repere[3 * j + 2] - repere[3 * i + 2];
      const bx = repere[3 * k] - repere[3 * i], by = repere[3 * k + 1] - repere[3 * i + 1], bz = repere[3 * k + 2] - repere[3 * i + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz);
      if (!l) continue;
      teinte[t] = 0.3 + 0.7 * Math.abs((nx * lumiere[0] + ny * lumiere[1] + nz * lumiere[2]) / l);
      profondeur[t] = repere[3 * i + 2] + repere[3 * j + 2] + repere[3 * k + 2];
      ordre.push(t);
    }
    ordre.sort((a, b) => profondeur[b] - profondeur[a]); // du plus loin au plus proche
    ctx.lineWidth = 1;
    ctx.lineJoin = "round";
    for (const t of ordre) {
      const i = f[7 * t], j = f[7 * t + 1], k = f[7 * t + 2], s = teinte[t];
      const r = Math.min(255, Math.round((f[7 * t + 3] * s + 0.03) * 255));
      const g = Math.min(255, Math.round((f[7 * t + 4] * s + 0.03) * 255));
      const b = Math.min(255, Math.round((f[7 * t + 5] * s + 0.03) * 255));
      const a = f[7 * t + 6];
      const couleur = a < 1 ? `rgba(${r},${g},${b},${a})` : `rgb(${r},${g},${b})`;
      ctx.fillStyle = couleur;
      ctx.strokeStyle = couleur; // le contour de même couleur bouche les liserés entre les triangles
      ctx.beginPath();
      ctx.moveTo(ecran[2 * i], ecran[2 * i + 1]);
      ctx.lineTo(ecran[2 * j], ecran[2 * j + 1]);
      ctx.lineTo(ecran[2 * k], ecran[2 * k + 1]);
      ctx.closePath();
      ctx.fill();
      if (a >= 1) ctx.stroke();
    }
  }

  /** Souris, doigts et molette. */
  installer() {
    const c = this.canvas;
    const pointeurs = new Map<number, { x: number; y: number }>();
    let depart: { camera: Camera; x: number; y: number; deplacer: boolean; ecart: number } | null = null;
    const centreEtEcart = () => {
      const p = [...pointeurs.values()];
      if (p.length < 2) return { x: p[0]?.x ?? 0, y: p[0]?.y ?? 0, ecart: 0 };
      return { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2, ecart: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) };
    };
    const commencer = (deplacer: boolean) => {
      if (!this.camera) return;
      const m = centreEtEcart();
      depart = { camera: { ...this.camera }, x: m.x, y: m.y, deplacer, ecart: m.ecart };
    };
    c.addEventListener("pointerdown", (e) => {
      if (!this.camera) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      pointeurs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      c.classList.add("tourne");
      this.interaction = true;
      commencer(pointeurs.size > 1 || e.shiftKey || e.button === 2);
    });
    c.addEventListener("pointermove", (e) => {
      if (!pointeurs.has(e.pointerId) || !depart || !this.camera) return;
      pointeurs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const m = centreEtEcart();
      const cam = { ...depart.camera };
      const dx = m.x - depart.x, dy = m.y - depart.y;
      if (depart.deplacer) { // la cible suit le pointeur, à l'échelle de la vue
        const pas = (2 * cam.distance * Math.tan(((cam.fov || 30) * Math.PI) / 360)) / Math.max(1, c.clientHeight);
        cam.cible = [0, 1, 2].map((k) => cam.cible[k] + (dx * cam.gauche[k] + dy * cam.haut[k]) * pas) as Point3;
        if (depart.ecart && m.ecart) cam.distance = this.borner(depart.camera.distance * (depart.ecart / m.ecart));
      } else { // le modèle suit le pointeur : la caméra tourne dans l'autre sens
        const lacet = -dx * 0.01, tangage = dy * 0.01;
        cam.gauche = tourner(cam.gauche, cam.haut, lacet);
        cam.visee = tourner(cam.visee, cam.haut, lacet);
        cam.haut = tourner(cam.haut, cam.gauche, tangage);
        cam.visee = tourner(cam.visee, cam.gauche, tangage);
      }
      this.camera = cam;
      this.redessiner();
    });
    const lever = (e: PointerEvent) => {
      pointeurs.delete(e.pointerId);
      depart = null;
      if (pointeurs.size) commencer(pointeurs.size > 1); // un doigt reste : la rotation reprend de là
      else {
        c.classList.remove("tourne");
        this.interaction = false; // dessin complet une fois le pointeur levé
        this.redessiner();
      }
    };
    c.addEventListener("pointerup", lever);
    c.addEventListener("pointercancel", lever);
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("dblclick", () => this.reinitialiser());
    c.addEventListener("wheel", (e) => {
      if (!this.camera) return;
      e.preventDefault();
      this.camera.distance = this.borner(this.camera.distance * 1.15 ** (e.deltaY > 0 ? 1 : -1));
      this.interaction = true;
      clearTimeout(this.minuterie);
      this.minuterie = window.setTimeout(() => {
        if (!c.classList.contains("tourne")) {
          this.interaction = false;
          this.redessiner();
        }
      }, 250);
      this.redessiner();
    }, { passive: false });
  }

  private borner(distance: number): number {
    const d = this.origine!.distance;
    return Math.max(d * 0.02, Math.min(d * 20, distance));
  }
}

/* --- Lecture d'un fichier à insérer -------------------------------------------------------------------------------- */

interface ModelePret {
  donnees: Uint8Array;
  format: "U3D" | "PRC";
  modele: Modele3D | null;
  vue: Vue3D | null;
  nom: string;
}

/**
 * Le modèle à insérer : un U3D ou un PRC est inséré tel quel ; un OBJ (avec ses couleurs si son .mtl est donné) ou un
 * STL est converti en U3D, que lisent les visionneuses de PDF.
 */
async function preparer(fichier: File, mtl: File | null): Promise<ModelePret> {
  const octets = await lire(fichier);
  const nom = fichier.name.replace(/\.[^.]+$/, "") || "Modèle 3D";
  if (estPrc(octets)) return { donnees: octets, format: "PRC", modele: null, vue: null, nom };
  if (estU3d(octets)) {
    let modele: Modele3D | null = null;
    try {
      modele = lireU3d(octets);
    } catch {
      // Inséré quand même : le lecteur de PDF saura peut-être l'afficher.
    }
    if (modele && !modele.pieces.length) modele = null;
    return { donnees: octets, format: "U3D", modele, vue: modele ? cameraPour(modele) : null, nom };
  }
  let modele: Modele3D;
  if (/\.stl$/i.test(fichier.name)) modele = lireStl(octets);
  else if (/\.obj$/i.test(fichier.name)) modele = lireObj(new TextDecoder().decode(octets), mtl ? new TextDecoder().decode(await lire(mtl)) : null);
  else throw new Error("format non reconnu : un fichier U3D, PRC, OBJ ou STL est attendu.");
  if (!modele.pieces.length) throw new Error("le fichier ne contient aucun triangle.");
  return { donnees: ecrireU3d(modele), format: "U3D", modele, vue: cameraPour(modele), nom };
}

/** Image d'un modèle à insérer, vu depuis sa caméra par défaut, ou vignette « 3D » pour un modèle que le site ne lit pas. */
function apercu(pret: ModelePret, largeur: number, hauteur: number): HTMLCanvasElement {
  if (pret.modele) {
    const v = new Visionneuse3D();
    v.definir(pret.modele, pret.vue);
    return v.rendu(largeur, hauteur);
  }
  const c = el("canvas", { width: largeur, height: hauteur });
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#f1f5f9";
  ctx.fillRect(0, 0, largeur, hauteur);
  const cote = Math.min(largeur, hauteur) * 0.36, x = largeur / 2, y = hauteur * 0.42;
  const faces: [string, number[][]][] = [
    ["#93c5fd", [[0, -1], [1, -0.5], [0, 0], [-1, -0.5]]], ["#2563eb", [[-1, -0.5], [0, 0], [0, 1], [-1, 0.5]]],
    ["#1d4ed8", [[0, 0], [1, -0.5], [1, 0.5], [0, 1]]],
  ];
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(1, cote / 30);
  ctx.strokeStyle = "#1e3a8a";
  for (const [couleur, points] of faces) {
    ctx.beginPath();
    points.forEach(([px, py], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x + px * cote * 0.87, y + py * cote));
    ctx.closePath();
    ctx.fillStyle = couleur;
    ctx.fill();
    ctx.stroke();
  }
  ctx.fillStyle = "#475569";
  ctx.textAlign = "center";
  ctx.font = `${Math.max(9, Math.round(Math.min(largeur, hauteur) * 0.055))}px system-ui, sans-serif`;
  ctx.fillText(`Modèle 3D « ${pret.nom} »`, largeur / 2, hauteur * 0.8, largeur * 0.92);
  ctx.fillText("à voir dans Adobe Acrobat Reader", largeur / 2, hauteur * 0.89, largeur * 0.92);
  return c;
}

async function enPng(c: HTMLCanvasElement): Promise<Uint8Array> {
  const b = await new Promise<Blob | null>((ok) => c.toBlob(ok, "image/png"));
  if (!b) throw new Error("mémoire insuffisante pour préparer l’image du modèle.");
  return lire(b);
}

/** Choisit un modèle 3D et le pose sur la page affichée, prêt à être placé. fichiers : déjà choisis (dépôt). */
export async function insererModele(app: Application, fichiers?: File[]) {
  if (!app.etat) return;
  fichiers ??= await choisirFichiers(TYPES_3D, true);
  if (!fichiers.length) return;
  const principal = fichiers.find(estFichier3d);
  if (!principal) {
    app.message("Choisissez un fichier U3D, PRC, OBJ ou STL (et, pour un OBJ, son fichier de couleurs .mtl).", "erreur");
    return;
  }
  const mtl = fichiers.find((f) => /\.mtl$/i.test(f.name)) ?? null;
  let pret: ModelePret;
  try {
    app.message(`Lecture de « ${principal.name} »…`, "info", 0);
    pret = await preparer(principal, mtl);
  } catch (e) {
    app.erreur(e, "Modèle 3D illisible");
    return;
  }
  await placerObjet(app, apercu(pret, 640, 480), {
    nom: "Modèle 3D", fraction: 0.6, largeurMax: 360,
    inserer: async (page, rect) => {
      const image = await enPng(apercu(pret, 1200, 900));
      await appel("insererModele3d", { page, rect, octets: pret.donnees, format: pret.format, apercu: image, vue: pret.vue, nom: pret.nom },
        { transferer: [pret.donnees.buffer as ArrayBuffer, image.buffer as ArrayBuffer] });
      await app.apresModification([page]);
      app.message("Modèle 3D ajouté (Ctrl+Z pour annuler). Il tourne dans Adobe Acrobat Reader ; les autres lecteurs montrent son image.", "succes", 12000);
    },
  });
  if (/\.obj$/i.test(principal.name) && !mtl) {
    app.message("Placez le modèle, puis « Valider ». Ses couleurs sont dans un fichier .mtl : choisissez-le avec le .obj pour les garder.", "info", 12000);
  }
}

/* --- Fenêtre « Modèles 3D du document » ------------------------------------------------------------------------------ */

interface Decode {
  octets: Uint8Array;
  modele: Modele3D | null;
  vue: Vue3D | null;
  message: string;
}

/** L'endroit de la page où se trouve le modèle, tel que le PDF l'affiche (image d'un modèle PRC). */
async function imageDansLaPage(m: InfoModele3D): Promise<HTMLCanvasElement> {
  const echelle = 2;
  const r = await appel("rendre", { page: m.page, echelle });
  const page = el("canvas", { width: r.largeur, height: r.hauteur });
  page.getContext("2d")!.putImageData(new ImageData(r.pixels as Uint8ClampedArray<ArrayBuffer>, r.largeur, r.hauteur), 0, 0);
  const [x0, y0, x1, y1] = m.rect.map((v) => Math.round(v * echelle));
  const c = el("canvas", { width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) });
  c.getContext("2d")!.drawImage(page, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  return c;
}

/** Ouvre les modèles 3D du document si il y en a, sinon propose d'en insérer un (accueil). */
export async function voirOuInserer(app: Application) {
  if (app.etat?.modeles3d) await fenetreModeles(app);
  else await insererModele(app);
}

export async function fenetreModeles(app: Application, annotChoisie?: number) {
  if (!app.etat) return;
  let liste = await appel("modeles3d");
  if (!liste.length) {
    await informer("Modèles 3D", "Ce document ne contient aucun modèle 3D.");
    return;
  }
  const f = fenetre("Modèles 3D du document", { classe: "large modeles3d" });
  const choix = el("div", { class: "choix-modeles", role: "listbox", "aria-label": "Modèles 3D" });
  const canvas = el("canvas", { class: "vue3d", role: "img", "aria-label": "Modèle 3D en relief" });
  const visionneuse = new Visionneuse3D(canvas);
  visionneuse.installer();
  const notes = el("p", { class: "aide notes3d", role: "status" });
  f.corps.append(el("div", { class: "grille-3d" }, choix, el("div", { class: "scene" }, canvas, notes, el("p", { class: "aide", text: AIDE }))));
  const observateur = new ResizeObserver(() => visionneuse.redessiner());
  observateur.observe(canvas);

  const decodes = new Map<number, Decode>();
  let courant: InfoModele3D | null = null;
  const boutonPied = (texte: string, action: () => void, classe = "bouton cadre") => el("button", { type: "button", class: classe, text: texte, onclick: action });
  const reinitialiser = boutonPied("Vue d’origine", () => visionneuse.reinitialiser());
  const allerPage = boutonPied("Aller à la page", () => {
    if (!courant) return;
    f.fermer();
    app.allerA(courant.page);
  });
  const fichier = boutonPied("Télécharger le fichier", () => {
    const d = courant && decodes.get(courant.flux);
    if (!courant || !d) return;
    const extension = courant.format.toLowerCase();
    telecharger(d.octets, `${base(courant.nom)}.${extension}`, "application/octet-stream");
  });
  fichier.title = "Le modèle tel qu’il est dans le PDF (.u3d ou .prc)";
  const obj = boutonPied("Télécharger en OBJ", () => {
    const d = courant && decodes.get(courant.flux);
    if (!courant || !d?.modele) return;
    const nom = base(courant.nom);
    const { obj: texteObj, mtl } = ecrireObj(d.modele, `${nom}.mtl`);
    const code = new TextEncoder();
    telecharger(zip([{ nom: `${nom}.obj`, octets: code.encode(texteObj) }, { nom: `${nom}.mtl`, octets: code.encode(mtl) }]), `${nom}-obj.zip`, "application/zip");
    notes.textContent = `Téléchargé : ${nom}-obj.zip (le modèle ${nom}.obj et ses couleurs ${nom}.mtl).`;
  });
  obj.title = "Le modèle au format OBJ, avec ses couleurs (.mtl), dans un fichier ZIP : lisible par la plupart des logiciels 3D et d’impression 3D";
  const retirer = boutonPied("Retirer du document", async () => {
    if (!courant) return;
    const m = courant;
    if (!(await confirmer("Retirer le modèle 3D", `Retirer « ${m.nom} » de la page ${m.page + 1} ? Ctrl+Z permet de revenir en arrière.`, "Retirer", { danger: true }))) return;
    try {
      await appel("retirerModele3d", { page: m.page, annot: m.annot });
      await app.apresModification([m.page]);
      liste = await appel("modeles3d");
      if (!liste.length) f.fermer();
      else remplir();
      app.message("Modèle 3D retiré (Ctrl+Z pour annuler).", "succes");
    } catch (e) {
      app.erreur(e, "Retrait impossible");
    }
  }, "bouton cadre danger");
  f.pied.append(reinitialiser, allerPage, fichier, obj, retirer, el("button", { type: "button", class: "bouton principal", text: "Fermer", onclick: () => f.fermer() }));

  const base = (nom: string) => nom.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]+/g, "_").trim() || "modèle 3D";

  async function choisir(m: InfoModele3D) {
    courant = m;
    for (const b of choix.children) b.setAttribute("aria-selected", String((b as HTMLElement).dataset.flux === String(m.flux)));
    let d = decodes.get(m.flux);
    if (!d) {
      notes.textContent = "Lecture du modèle…";
      try {
        const r = await appel("modele3d", { flux: m.flux });
        let modele: Modele3D | null = null, message = "";
        if (m.format === "PRC") {
          message = "Ce modèle est au format PRC (Adobe), que le site ne sait pas afficher : voici l’image que le PDF montre à sa place. Téléchargez le fichier pour l’ouvrir dans un logiciel 3D, ou ouvrez le PDF dans Adobe Acrobat Reader.";
        } else {
          try {
            modele = lireU3d(r.octets);
            if (!modele.pieces.length) {
              modele = null;
              message = "Ce modèle ne contient aucun triangle à afficher.";
            }
          } catch (e) {
            message = `Ce modèle U3D n’a pas pu être lu (${e instanceof Error ? e.message : e}). Vous pouvez quand même télécharger le fichier.`;
          }
        }
        d = { octets: r.octets, modele, vue: r.vue, message };
        decodes.set(m.flux, d);
      } catch (e) {
        notes.textContent = "";
        app.erreur(e, "Modèle 3D illisible");
        return;
      }
    }
    if (courant !== m) return; // un autre modèle a été choisi entre-temps
    visionneuse.definir(d.modele, d.vue, d.modele ? null : await imageDansLaPage(m));
    const compte = d.modele && (visionneuse.plafonne
      ? `${pluriel(nombreTriangles(d.modele), "triangle")}, affichés simplifiés (${pluriel(visionneuse.nombreFaces, "triangle")}) pour rester fluides ; les téléchargements les gardent tous.`
      : `${pluriel(nombreTriangles(d.modele), "triangle")}.`);
    notes.textContent = d.modele ? [compte, ...d.modele.remarques].join(" ") : d.message;
    reinitialiser.disabled = obj.disabled = !d.modele;
    canvas.classList.toggle("immobile", !d.modele);
  }

  function remplir() {
    choix.replaceChildren(...liste.map((m) => {
      const b = el("button", { type: "button", class: "choix-modele", role: "option", "aria-selected": "false" },
        el("span", { html: icone("cube") }), el("span", {}, el("strong", { text: m.nom }), el("span", { text: `Page ${m.page + 1} · ${m.format} · ${tailleLisible(m.taille)}` })));
      b.dataset.flux = String(m.flux);
      b.addEventListener("click", () => choisir(m));
      return b;
    }));
    const premier = liste.find((m) => m.annot === annotChoisie) ?? liste.find((m) => m.flux === courant?.flux) ?? liste[0];
    choisir(premier);
  }
  remplir();
  await f.fermee;
  observateur.disconnect();
}
