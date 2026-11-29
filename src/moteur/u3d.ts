/**
 * Modèles 3D : format U3D (ECMA-363) en lecture et en écriture, import OBJ (avec ses couleurs .mtl) et STL, export OBJ,
 * caméra par défaut. Sans dépendance : sert au moteur (Web Worker), à l'interface et aux tests. Même code que pdf3d.py
 * de PDF Toolkit 2 (Windows).
 *
 * Le U3D est lu ici : nœuds, transformations, maillages de base (CLOD), shaders et matériaux. Les maillages progressifs
 * (niveaux de détail ajoutés par blocs 0xFFFFFF3C), les nuages de points, les lignes et les textures ne sont pas décodés :
 * le modèle est alors affiché sans eux, avec une remarque. Le PRC (format d'Adobe, très différent) n'est pas lu.
 */

export type Point3 = [number, number, number];
export type Couleur4 = [number, number, number, number];
export type Triangle = [number, number, number];

/** Un maillage : sommets, triangles (indices des sommets) et couleur RVBA de chaque triangle. */
export interface Piece {
  nom: string;
  sommets: Point3[];
  triangles: Triangle[];
  couleurs: Couleur4[];
}

/** Un modèle décodé : pièces placées dans le monde, et ce qui n'a pas pu être affiché. */
export interface Modele3D {
  pieces: Piece[];
  remarques: string[];
}

/** Vue d'une caméra : matrice C2W du PDF (12 nombres : axes gauche, haut, visée, puis position), distance au centre
 * de rotation, angle de champ en degrés (null : projection orthographique). */
export interface Vue3D {
  c2w: number[];
  distance: number | null;
  fov: number | null;
}

export class ErreurU3D extends Error {}

/* --- Codage arithmétique (ECMA-363, clause 10 et annexe A) ------------------------------------------------------ */

const CONTEXTE8 = 0; // valeurs non compressées : 256 symboles équiprobables
const STATIQUE = 0x400; // contextes ≥ STATIQUE : statiques, STATIQUE + R pour R valeurs équiprobables
const PLAGE_MAX = STATIQUE + 0x3fff; // au-delà, la valeur « compressée » est écrite telle quelle
const ELEPHANT = 0x1fff; // au-delà de ce total, un histogramme dynamique est divisé par deux
const SYMBOLE_MAX = 0xffff;
const CTX_OMBRAGE = 1; // le seul contexte dynamique des maillages de base (cShading)

const INVERSE8 = Uint8Array.from({ length: 256 }, (_, i) => {
  let r = 0;
  for (let k = 0; k < 8; k++) if (i & (1 << k)) r |= 1 << (7 - k);
  return r;
});
let inverse15: Uint16Array | null = null;

function inverse15De(v: number): number {
  if (!inverse15) {
    inverse15 = new Uint16Array(1 << 15);
    for (let i = 0; i < 1 << 15; i++) {
      let r = 0;
      for (let k = 0; k < 15; k++) if (i & (1 << k)) r |= 1 << (14 - k);
      inverse15[i] = r;
    }
  }
  return inverse15[v];
}

/** Histogrammes des contextes dynamiques : effectif de chaque symbole (0 : échappement, effectif initial 1). */
class Histogrammes {
  effectifs = new Map<number, number[]>();
  totaux = new Map<number, number>();

  ajouter(contexte: number, symbole: number) {
    if (symbole >= SYMBOLE_MAX) return;
    let effectifs = this.effectifs.get(contexte);
    if (!effectifs) {
      effectifs = [1];
      this.effectifs.set(contexte, effectifs);
      this.totaux.set(contexte, 1);
    }
    while (effectifs.length <= symbole) effectifs.push(0);
    if (this.totaux.get(contexte)! >= ELEPHANT) {
      let total = 0;
      for (let i = 0; i < effectifs.length; i++) total += (effectifs[i] >>= 1);
      effectifs[0] += 1;
      this.totaux.set(contexte, total + 1);
    }
    effectifs[symbole] += 1;
    this.totaux.set(contexte, this.totaux.get(contexte)! + 1);
  }
}

/** Lecture d'un bloc de données (chaque bloc a son propre état de décodage et ses propres contextes). */
class Lecteur {
  private readonly d: Uint8Array;
  private readonly vue: DataView;
  private readonly taille: number; // en bits
  pos = 0; // position de lecture, en bits
  private bas = 0;
  private haut = 0xffff;
  private debord = 0;
  private readonly h = new Histogrammes();
  private readonly compresse: boolean;

  constructor(donnees: Uint8Array, compresse = true) {
    this.compresse = compresse;
    this.taille = donnees.length * 8;
    this.d = new Uint8Array(donnees.length + 8);
    this.d.set(donnees);
    this.vue = new DataView(this.d.buffer);
  }

  /** n bits (n ≤ 15) lus à partir de la position pos, le premier en poids faible. */
  private bits(pos: number, n: number): number {
    const i = pos >> 3;
    const v = (this.d[i] | (this.d[i + 1] << 8) | (this.d[i + 2] << 16) | (this.d[i + 3] << 24)) >>> 0;
    return (v >>> (pos & 7)) & ((1 << n) - 1);
  }

  private symbole(contexte: number): number {
    const pos = this.pos;
    if (pos > this.taille + 64) throw new ErreurU3D("fin des données atteinte");
    const code = (this.bits(pos, 1) << 15) | inverse15De(this.bits(pos + 1 + this.debord, 15));
    let bas = this.bas, haut = this.haut;
    const etendue = haut + 1 - bas;
    let total: number, cumul: number, effectif: number, symbole: number;
    if (contexte === CONTEXTE8 || contexte >= STATIQUE) {
      total = contexte === CONTEXTE8 ? 256 : contexte - STATIQUE;
      if (total <= 0) throw new ErreurU3D("contexte vide");
      cumul = Math.floor((total * (1 + code - bas) - 1) / etendue);
      if (cumul < 0 || cumul >= total) throw new ErreurU3D("données incohérentes");
      symbole = cumul + 1;
      effectif = 1;
    } else {
      const effectifs = this.h.effectifs.get(contexte);
      if (!effectifs) {
        total = 1;
        symbole = 0;
        cumul = 0;
        effectif = 1;
      } else {
        total = this.h.totaux.get(contexte)!;
        const cible = Math.floor((total * (1 + code - bas) - 1) / etendue);
        if (cible < 0 || cible >= total) throw new ErreurU3D("données incohérentes");
        cumul = 0;
        symbole = 0;
        effectif = effectifs[0];
        for (let s = 0; s < effectifs.length; s++) {
          symbole = s;
          effectif = effectifs[s];
          if (cumul + effectif > cible) break;
          cumul += effectif;
        }
      }
      this.h.ajouter(contexte, symbole);
    }
    haut = bas - 1 + Math.floor((etendue * (cumul + effectif)) / total);
    bas = bas + Math.floor((etendue * cumul) / total);
    let decalage = 0;
    while ((bas & 0x8000) === (haut & 0x8000)) {
      bas = (bas & 0x7fff) << 1;
      haut = ((haut & 0x7fff) << 1) | 1;
      decalage++;
    }
    const basGarde = bas & 0x8000, hautGarde = haut & 0x8000;
    if (decalage) {
      decalage += this.debord;
      this.debord = 0;
    }
    while (bas & 0x4000 && !(haut & 0x4000)) {
      bas = (bas & 0x3fff) << 1;
      haut = ((haut & 0x3fff) << 1) | 1;
      this.debord++;
    }
    this.bas = bas | basGarde;
    this.haut = haut | hautGarde;
    this.pos = pos + decalage;
    return symbole;
  }

  private neutre(): boolean {
    return this.bas === 0 && this.haut === 0xffff && this.debord === 0;
  }

  /** n octets bruts si le décodeur est dans l'état neutre et aligné sur un octet, sinon null. */
  private brut(n: number): number | null {
    if (!this.neutre() || this.pos & 7) return null;
    const debut = this.pos >> 3;
    if (debut + n > this.taille >> 3) throw new ErreurU3D("fin des données atteinte");
    this.pos += 8 * n;
    return debut;
  }

  u8(): number {
    if (this.neutre()) {
      if (this.pos >= this.taille) throw new ErreurU3D("fin des données atteinte");
      const v = this.bits(this.pos, 8);
      this.pos += 8;
      return v;
    }
    return INVERSE8[this.symbole(CONTEXTE8) - 1];
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  u32(): number {
    const i = this.brut(4);
    if (i !== null) return this.vue.getUint32(i, true);
    return this.u16() + this.u16() * 65536;
  }

  i16(): number {
    const v = this.u16();
    return v & 0x8000 ? v - 0x10000 : v;
  }

  f32(): number {
    const i = this.brut(4);
    if (i !== null) return this.vue.getFloat32(i, true);
    const v = new DataView(new ArrayBuffer(4));
    v.setUint32(0, this.u32(), true);
    return v.getFloat32(0, true);
  }

  /** n nombres F32 à la suite. */
  flottants(n: number): number[] {
    const i = this.brut(4 * n);
    if (i !== null) return Array.from({ length: n }, (_, k) => this.vue.getFloat32(i + 4 * k, true));
    return Array.from({ length: n }, () => this.f32());
  }

  chaine(): string {
    const n = this.u16();
    const octets = new Uint8Array(n);
    for (let k = 0; k < n; k++) octets[k] = this.u8();
    return new TextDecoder().decode(octets);
  }

  private compressee(contexte: number, lire: () => number): number {
    if (!this.compresse || contexte === CONTEXTE8 || contexte >= PLAGE_MAX) return lire();
    const s = this.symbole(contexte);
    if (s) return s - 1;
    const v = lire();
    if (contexte < STATIQUE) this.h.ajouter(contexte, v + 1);
    return v;
  }

  cu32(contexte: number): number {
    return this.compressee(contexte, () => this.u32());
  }

  /** Position en octets (valable dans l'état neutre, hors des valeurs compressées). */
  octet(): number {
    return (this.pos + 7) >> 3;
  }
}

/** Écriture d'un bloc de données, symétrique de Lecteur (ECMA-363, 10.4). */
class Ecrivain {
  private d = new Uint8Array(1024);
  private pos = 0;
  private bas = 0;
  private haut = 0xffff;
  private debord = 0;
  private readonly h = new Histogrammes();
  private compression = false;

  private place(octets: number) {
    if (octets <= this.d.length) return;
    const n = new Uint8Array(Math.max(octets, this.d.length * 2));
    n.set(this.d);
    this.d = n;
  }

  private bit(b: number) {
    this.place((this.pos >> 3) + 1);
    if (b) this.d[this.pos >> 3] |= 1 << (this.pos & 7);
    this.pos++;
  }

  /** Écrit un symbole ; true si c'est l'échappement qui a été écrit (la valeur suit alors en clair). */
  private symbole(contexte: number, symbole: number): boolean {
    let total: number, cumul: number, effectif: number;
    if (contexte === CONTEXTE8 || contexte >= STATIQUE) {
      total = contexte === CONTEXTE8 ? 256 : contexte - STATIQUE;
      cumul = symbole - 1;
      effectif = 1;
    } else {
      const effectifs = this.h.effectifs.get(contexte);
      total = effectifs ? this.h.totaux.get(contexte)! : 1;
      effectif = effectifs && symbole < effectifs.length ? effectifs[symbole] : 0;
      if (effectif === 0) {
        symbole = 0;
        effectif = effectifs ? effectifs[0] : 1;
        cumul = 0;
      } else {
        cumul = 0;
        for (let s = 0; s < symbole; s++) cumul += effectifs![s];
      }
    }
    const etendue = this.haut + 1 - this.bas;
    this.haut = this.bas - 1 + Math.floor((etendue * (cumul + effectif)) / total);
    this.bas = this.bas + Math.floor((etendue * cumul) / total);
    if (contexte !== CONTEXTE8 && contexte < STATIQUE) this.h.ajouter(contexte, symbole);
    let b = this.bas >> 15;
    while ((this.haut & 0x8000) === (this.bas & 0x8000)) {
      this.haut = ((this.haut & 0x7fff) << 1) | 1;
      this.bit(b);
      while (this.debord) {
        this.debord--;
        this.bit(b ^ 1);
      }
      this.bas = (this.bas & 0x7fff) << 1;
      b = this.bas >> 15;
    }
    while (!(this.haut & 0x4000) && this.bas & 0x4000) {
      this.haut = (((this.haut & 0x7fff) << 1) & 0xffff) | 0x8001;
      this.bas = (this.bas << 1) & 0x7fff;
      this.debord++;
    }
    return symbole === 0;
  }

  private neutre(): boolean {
    return this.bas === 0 && this.haut === 0xffff && this.debord === 0 && !(this.pos & 7);
  }

  /** Octets écrits tels quels : équivalent à une suite de u8 quand le codeur est dans l'état neutre. */
  brut(octets: Uint8Array) {
    if (!this.neutre()) {
      for (const o of octets) this.symbole(CONTEXTE8, INVERSE8[o] + 1);
      return;
    }
    const debut = this.pos >> 3;
    this.place(debut + octets.length);
    this.d.set(octets, debut);
    this.pos += 8 * octets.length;
  }

  u8(v: number) {
    this.brut(Uint8Array.of(v & 0xff));
  }

  u16(v: number) {
    this.brut(Uint8Array.of(v & 0xff, (v >> 8) & 0xff));
  }

  u32(v: number) {
    const o = new Uint8Array(4);
    new DataView(o.buffer).setUint32(0, v >>> 0, true);
    this.brut(o);
  }

  f32(v: number) {
    this.flottants([v]);
  }

  flottants(valeurs: number[]) {
    const o = new Uint8Array(4 * valeurs.length);
    const vue = new DataView(o.buffer);
    valeurs.forEach((v, k) => vue.setFloat32(4 * k, v, true));
    this.brut(o);
  }

  chaine(texte: string) {
    const o = new TextEncoder().encode(texte);
    this.u16(o.length);
    this.brut(o);
  }

  cu32(contexte: number, v: number) {
    this.compression = true;
    if (contexte === CONTEXTE8 || contexte >= PLAGE_MAX) this.u32(v);
    else if (this.symbole(contexte, v + 1)) {
      this.u32(v);
      if (contexte < STATIQUE) this.h.ajouter(contexte, v + 1);
    }
  }

  donnees(): Uint8Array {
    if (!this.compression) return this.d.slice(0, (this.pos + 7) >> 3);
    this.u32(0); // vide le codeur ; puis 4 octets nuls, comme le kit de référence d'Intel
    const fin = (this.pos + 7) >> 3;
    const r = new Uint8Array(fin + 4);
    r.set(this.d.subarray(0, fin));
    return r;
  }
}

function concat(morceaux: Uint8Array[]): Uint8Array {
  const r = new Uint8Array(morceaux.reduce((s, m) => s + m.length, 0));
  let o = 0;
  for (const m of morceaux) {
    r.set(m, o);
    o += m.length;
  }
  return r;
}

function bloc(type: number, donnees: Uint8Array): Uint8Array {
  const r = new Uint8Array(12 + donnees.length + ((4 - (donnees.length % 4)) % 4));
  const v = new DataView(r.buffer);
  v.setUint32(0, type >>> 0, true);
  v.setUint32(4, donnees.length, true);
  v.setUint32(8, 0, true);
  r.set(donnees, 12);
  return r;
}

function* blocs(donnees: Uint8Array, debut = 0, fin = donnees.length): Generator<[number, Uint8Array]> {
  const v = new DataView(donnees.buffer, donnees.byteOffset, donnees.byteLength);
  let o = debut;
  while (o + 12 <= fin) {
    const type = v.getUint32(o, true), taille = v.getUint32(o + 4, true), meta = v.getUint32(o + 8, true);
    const d = o + 12;
    if (d + taille > fin) throw new ErreurU3D("bloc tronqué");
    yield [type, donnees.subarray(d, d + taille)];
    o = d + ((taille + 3) & ~3) + ((meta + 3) & ~3);
  }
}

/* --- Lecture du U3D ------------------------------------------------------------------------------------------------ */

export const COULEUR_DEFAUT: Couleur4 = [0.72, 0.72, 0.74, 1];
const IDENTITE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export const estU3d = (d: Uint8Array) => d.length >= 4 && d[0] === 0x55 && d[1] === 0x33 && d[2] === 0x44 && d[3] === 0;
export const estPrc = (d: Uint8Array) => d.length >= 3 && d[0] === 0x50 && d[1] === 0x52 && d[2] === 0x43;

/** Produit de deux matrices 4 × 4 rangées par colonnes (convention U3D). */
function produit(a: number[], b: number[]): number[] {
  const r = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let l = 0; l < 4; l++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + l] * b[c * 4 + k];
    r[c * 4 + l] = s;
  }
  return r;
}

const appliquer = (m: number[], [x, y, z]: Point3): Point3 =>
  [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];

interface Noeud {
  parents: [string, number[]][];
  ressource: string | null;
  visible: boolean;
}
interface Declaration {
  /** Nombre de triangles du maillage complet. */
  faces: number;
  normales: boolean;
  ombrages: [number, number][];
}
interface Maillage {
  sommets: Point3[];
  triangles: Triangle[];
  ombrages: number[];
  couleurs: (Couleur4 | null)[];
}
interface Etat {
  compresse: boolean;
  noeuds: Map<string, Noeud>;
  declarations: Map<string, Declaration>;
  maillages: Map<string, Maillage>;
  modificateurs: Map<string, string[][]>;
  shaders: Map<string, string>;
  materiaux: Map<string, Couleur4>;
  notes: Set<string>;
}

/** Décode un fichier U3D : pièces placées dans le monde. */
export function lireU3d(donnees: Uint8Array): Modele3D {
  if (!estU3d(donnees)) throw new ErreurU3D("ce n’est pas un fichier U3D");
  const etat: Etat = {
    compresse: true, noeuds: new Map(), declarations: new Map(), maillages: new Map(), modificateurs: new Map(),
    shaders: new Map(), materiaux: new Map(), notes: new Set(),
  };
  lireBlocs(donnees, 0, donnees.length, etat, true);
  return construire(etat);
}

function parents(l: Lecteur): [string, number[]][] {
  const r: [string, number[]][] = [];
  for (let n = l.u32(); n > 0; n--) {
    const nom = l.chaine();
    r.push([nom, l.flottants(16)]);
  }
  return r;
}

function lireBlocs(donnees: Uint8Array, debut: number, fin: number, etat: Etat, racine = false) {
  for (const [type, d] of blocs(donnees, debut, fin)) {
    if (type === 0x00443355 && racine) {
      const l = new Lecteur(d);
      l.i16();
      l.i16();
      etat.compresse = !(l.u32() & 0x4);
      continue;
    }
    try {
      lireBloc(type, d, new Lecteur(d, etat.compresse), etat);
    } catch (e) {
      throw new ErreurU3D(`bloc ${type.toString(16).toUpperCase()} illisible (${e instanceof Error ? e.message : e})`);
    }
  }
}

function lireBloc(type: number, d: Uint8Array, l: Lecteur, etat: Etat) {
  switch (type) {
    case 0xffffff14: { // chaîne de modificateurs : ses blocs suivent son en-tête
      l.chaine();
      l.u32();
      const attributs = l.u32();
      let o = l.octet() + (attributs & 1 ? 16 : 0) + (attributs & 2 ? 24 : 0);
      o += (4 - (o % 4)) % 4;
      if (o + 4 > d.length) throw new ErreurU3D("chaîne tronquée");
      if (new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(o, true)) lireBlocs(d, o + 4, d.length, etat);
      break;
    }
    case 0xffffff21:
    case 0xffffff22: { // nœud groupe ou modèle
      const nom = l.chaine();
      const noeud: Noeud = { parents: parents(l), ressource: null, visible: true };
      if (type === 0xffffff22) {
        noeud.ressource = l.chaine();
        noeud.visible = l.u32() !== 0;
      }
      etat.noeuds.set(nom, noeud);
      break;
    }
    case 0xffffff23:
    case 0xffffff24: { // lumière, vue : seule leur place compte (ils peuvent avoir des enfants)
      const nom = l.chaine();
      if (!etat.noeuds.has(nom)) etat.noeuds.set(nom, { parents: parents(l), ressource: null, visible: false });
      break;
    }
    case 0xffffff31: {
      const nom = l.chaine();
      l.u32();
      const attributs = l.u32();
      const faces = l.u32();
      for (let k = 0; k < 5; k++) l.u32(); // positions, normales, diffuses, spéculaires, textures
      const ombrages: [number, number][] = [];
      for (let n = l.u32(); n > 0; n--) {
        const a = l.u32();
        const couches = l.u32();
        for (let k = 0; k < couches; k++) l.u32();
        l.u32();
        ombrages.push([a, couches]);
      }
      // Résolutions minimale et maximale : sans effet ici. Des écrivains mettent 0 et le maximum tout en donnant tout le
      // maillage dans la base : seul un maillage de base incomplet signale des niveaux de détail non décodés.
      l.u32();
      l.u32();
      etat.declarations.set(nom, { faces, normales: !(attributs & 1), ombrages });
      break;
    }
    case 0xffffff3b: {
      const nom = l.chaine();
      const decl = etat.declarations.get(nom);
      if (!decl) break;
      l.u32();
      const [faces, positions, normales, diffuses, speculaires, textures] = [l.u32(), l.u32(), l.u32(), l.u32(), l.u32(), l.u32()];
      if (faces < decl.faces) etat.notes.add("progressif"); // le reste des triangles est dans des blocs progressifs, non décodés
      const v = l.flottants(3 * positions);
      const sommets: Point3[] = Array.from({ length: positions }, (_, i) => [v[3 * i], v[3 * i + 1], v[3 * i + 2]]);
      l.flottants(3 * normales);
      const c = l.flottants(4 * diffuses);
      const palette: Couleur4[] = Array.from({ length: diffuses }, (_, i) => [c[4 * i], c[4 * i + 1], c[4 * i + 2], c[4 * i + 3]]);
      l.flottants(4 * speculaires + 4 * textures);
      const ombrages = decl.ombrages.length ? decl.ombrages : [[0, 0] as [number, number]];
      const triangles: Triangle[] = [], ids: number[] = [], couleurs: (Couleur4 | null)[] = [];
      for (let f = 0; f < faces; f++) {
        const id = l.cu32(CTX_OMBRAGE);
        const [attributs, couches] = ombrages[id] ?? ombrages[0];
        const coins: number[] = [], coinsCouleur: number[] = [];
        for (let k = 0; k < 3; k++) {
          coins.push(l.cu32(STATIQUE + positions));
          if (decl.normales) l.cu32(STATIQUE + normales);
          if (attributs & 1) coinsCouleur.push(l.cu32(STATIQUE + diffuses));
          if (attributs & 2) l.cu32(STATIQUE + speculaires);
          for (let n = 0; n < couches; n++) l.cu32(STATIQUE + textures);
        }
        if (Math.max(...coins) >= positions) throw new ErreurU3D("indice de sommet invalide");
        triangles.push(coins as Triangle);
        ids.push(id);
        couleurs.push(coinsCouleur.length && coinsCouleur.every((i) => i < palette.length)
          ? [0, 1, 2, 3].map((k) => coinsCouleur.reduce((s, i) => s + palette[i][k], 0) / 3) as Couleur4
          : null);
      }
      etat.maillages.set(nom, { sommets, triangles, ombrages: ids, couleurs });
      break;
    }
    case 0xffffff3c:
      etat.notes.add("progressif");
      break;
    case 0xffffff36: case 0xffffff37: case 0xffffff3e: case 0xffffff3f:
      etat.notes.add("lignes");
      break;
    case 0xffffff45: {
      const nom = l.chaine();
      l.u32();
      l.u32();
      const listes: string[][] = [];
      for (let n = l.u32(); n > 0; n--) {
        const liste: string[] = [];
        for (let k = l.u32(); k > 0; k--) liste.push(l.chaine());
        listes.push(liste);
      }
      if (!etat.modificateurs.has(nom)) etat.modificateurs.set(nom, listes); // celui de la chaîne du nœud d'abord
      break;
    }
    case 0xffffff53: {
      const nom = l.chaine();
      l.u32();
      l.f32();
      for (let k = 0; k < 5; k++) l.u32();
      etat.shaders.set(nom, l.chaine());
      break;
    }
    case 0xffffff54: {
      const nom = l.chaine();
      l.u32();
      const v = l.flottants(14);
      // Couleur affichée : la diffuse, éclaircie par l'émissive (matériaux « lumineux » sans diffuse).
      const c = [0, 1, 2].map((k) => Math.min(1, Math.max(0, v[3 + k] + v[9 + k])));
      etat.materiaux.set(nom, [c[0], c[1], c[2], Math.min(1, Math.max(0.05, v[13]))]);
      break;
    }
    case 0xffffff55:
    case 0xffffff5c:
      etat.notes.add("textures");
      break;
  }
}

/** Matrices du nœud dans le monde, une par chemin jusqu'à la racine (nœud sans nom). */
function matricesMonde(nom: string, noeuds: Map<string, Noeud>, pile: string[] = []): number[][] {
  const noeud = noeuds.get(nom);
  if (nom === "" || !noeud) return [IDENTITE];
  if (pile.includes(nom) || pile.length > 64) return [];
  if (!noeud.parents.length) return [IDENTITE];
  const r: number[][] = [];
  for (const [parent, locale] of noeud.parents) {
    for (const m of matricesMonde(parent, noeuds, [...pile, nom])) {
      r.push(produit(m, locale));
      if (r.length >= 256) return r;
    }
  }
  return r;
}

function construire(etat: Etat): Modele3D {
  const pieces: Piece[] = [];
  const utilises = new Set<string>();
  for (const [nom, noeud] of etat.noeuds) {
    const m = noeud.ressource !== null ? etat.maillages.get(noeud.ressource) : undefined;
    if (!m || !noeud.visible) continue;
    utilises.add(noeud.ressource!);
    const listes = etat.modificateurs.get(nom) ?? etat.modificateurs.get(noeud.ressource!) ?? [];
    const palette = new Map<number, Couleur4>();
    for (const id of new Set(m.ombrages)) {
      const liste = listes[id] ?? listes[0] ?? [];
      const materiau = liste.length ? etat.shaders.get(liste[0]) : undefined;
      palette.set(id, (materiau !== undefined && etat.materiaux.get(materiau)) || COULEUR_DEFAUT);
    }
    const couleurs = m.couleurs.map((c, i) => c ?? palette.get(m.ombrages[i])!);
    for (const matrice of matricesMonde(nom, etat.noeuds)) {
      pieces.push({ nom, sommets: m.sommets.map((p) => appliquer(matrice, p)), triangles: m.triangles, couleurs });
    }
  }
  if (!pieces.length) { // maillages sans nœud (fichier incomplet) : affichés tels quels
    for (const [nom, m] of etat.maillages) {
      if (!utilises.has(nom)) pieces.push({ nom, sommets: m.sommets, triangles: m.triangles, couleurs: m.couleurs.map((c) => c ?? COULEUR_DEFAUT) });
    }
  }
  const remarques: string[] = [];
  if (etat.notes.has("progressif")) {
    remarques.push("Ce modèle est enregistré en plusieurs niveaux de détail : seule sa version de base est affichée, plus simple que l’original.");
  }
  if (etat.notes.has("textures")) remarques.push("Les textures (images plaquées sur le modèle) ne sont pas affichées.");
  if (etat.notes.has("lignes")) remarques.push("Les lignes et les nuages de points du modèle ne sont pas affichés.");
  return { pieces: pieces.filter((p) => p.triangles.length), remarques };
}

export const nombreTriangles = (m: Modele3D) => m.pieces.reduce((s, p) => s + p.triangles.length, 0);

export function bornes(m: Modele3D): [Point3, Point3] {
  const bas: Point3 = [Infinity, Infinity, Infinity], haut: Point3 = [-Infinity, -Infinity, -Infinity];
  for (const p of m.pieces) for (const s of p.sommets) for (let k = 0; k < 3; k++) {
    if (s[k] < bas[k]) bas[k] = s[k];
    if (s[k] > haut[k]) haut[k] = s[k];
  }
  return bas[0] === Infinity ? [[0, 0, 0], [0, 0, 0]] : [bas, haut];
}

/* --- Écriture du U3D ----------------------------------------------------------------------------------------------- */

const arrondi = (c: Couleur4 | number[]): Couleur4 =>
  [0, 1, 2, 3].map((k) => Math.round((c[k] ?? 1) * 10000) / 10000) as Couleur4;

function nomAscii(nom: string, pris: Set<string>): string {
  const base = nom.replace(/[^0-9A-Za-z_-]+/g, "_").replace(/^_+|_+$/g, "") || "objet";
  let candidat = base;
  for (let i = 1; pris.has(candidat); i++) candidat = `${base}_${i}`;
  pris.add(candidat);
  return candidat;
}

function simple(remplir: (e: Ecrivain) => void): Uint8Array {
  const e = new Ecrivain();
  remplir(e);
  return e.donnees();
}

function chaine(nom: string, type: number, contenu: Uint8Array[]): Uint8Array {
  const e = new Ecrivain();
  e.chaine(nom);
  e.u32(type);
  e.u32(0);
  let tete = e.donnees();
  if (tete.length % 4) tete = concat([tete, new Uint8Array(4 - (tete.length % 4))]);
  const nombre = new Uint8Array(4);
  new DataView(nombre.buffer).setUint32(0, contenu.length, true);
  return bloc(0xffffff14, concat([tete, nombre, ...contenu]));
}

/** Encode un modèle en fichier U3D : maillages de base, un matériau par couleur, sans perte de précision. */
export function ecrireU3d(modele: Modele3D): Uint8Array {
  const declarations: Uint8Array[] = [], suites: Uint8Array[] = [], ombrages: Uint8Array[] = [];
  const pris = new Set<string>();
  const materiaux = new Map<string, string>(); // couleur → nom du shader
  for (const piece of modele.pieces) {
    if (!piece.triangles.length) continue;
    const nom = nomAscii(piece.nom, pris);
    const nomMaillage = `${nom}_maillage`;
    // Une liste de shaders par couleur utilisée dans la pièce.
    const couleursPiece: Couleur4[] = [];
    const indices = new Map<string, number>();
    const cles = piece.couleurs.map((c) => {
      const a = arrondi(c);
      const cle = a.join();
      if (!indices.has(cle)) {
        indices.set(cle, couleursPiece.length);
        couleursPiece.push(a);
      }
      return cle;
    });
    for (const c of couleursPiece) {
      const cle = c.join();
      if (materiaux.has(cle)) continue;
      const shader = `couleur${materiaux.size + 1}`;
      materiaux.set(cle, shader);
      ombrages.push(bloc(0xffffff53, simple((e) => {
        e.chaine(shader); e.u32(1); e.f32(0); e.u32(0x617); e.u32(0x606); e.u32(1); e.u32(0); e.u32(0); e.chaine(shader);
      })));
      const [r, g, b, a] = c;
      ombrages.push(bloc(0xffffff54, simple((e) => {
        e.chaine(shader);
        e.u32(0x3f);
        e.flottants([r * 0.3, g * 0.3, b * 0.3, r, g, b, 0.15, 0.15, 0.15, 0, 0, 0, 0.1, a]);
      })));
    }
    const noeud = bloc(0xffffff22, simple((e) => {
      e.chaine(nom); e.u32(1); e.chaine(""); e.flottants(IDENTITE); e.chaine(nomMaillage); e.u32(3);
    }));
    const modificateur = bloc(0xffffff45, simple((e) => {
      e.chaine(nom); e.u32(1); e.u32(1); e.u32(couleursPiece.length);
      for (const c of couleursPiece) {
        e.u32(1);
        e.chaine(materiaux.get(c.join())!);
      }
    }));
    declarations.push(chaine(nom, 0, [noeud, modificateur]));

    const { sommets, triangles } = piece;
    const normales: Point3[] = triangles.map(([i, j, k]) => {
      const a = sommets[i], b = sommets[j], c = sommets[k];
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n: Point3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const l = Math.hypot(...n);
      return l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : [0, 0, 1];
    });
    const [nf, np, nn] = [triangles.length, sommets.length, normales.length];
    const decl = simple((e) => {
      e.chaine(nomMaillage); e.u32(0);
      e.u32(0); e.u32(nf); e.u32(np); e.u32(nn); e.u32(0); e.u32(0); e.u32(0);
      e.u32(couleursPiece.length);
      couleursPiece.forEach((_, i) => { e.u32(0); e.u32(0); e.u32(i); });
      e.u32(np); e.u32(np);
      e.u32(1000); e.u32(1000); e.u32(1000);
      e.flottants([1, 1, 1, 1, 1]);
      // Normales des triangles ; celles qui font moins de 45° à un même sommet sont fusionnées (lissage).
      e.flottants([0.7, 0.5, 0.985]);
      e.u32(0);
    });
    declarations.push(chaine(nomMaillage, 1, [bloc(0xffffff31, decl)]));

    const e = new Ecrivain();
    e.chaine(nomMaillage);
    e.u32(0);
    for (const n of [nf, np, nn, 0, 0, 0]) e.u32(n);
    e.flottants(sommets.flat());
    e.flottants(normales.flat());
    triangles.forEach((t, f) => {
      e.cu32(CTX_OMBRAGE, indices.get(cles[f])!);
      for (const coin of t) {
        e.cu32(STATIQUE + np, coin);
        e.cu32(STATIQUE + nn, f);
      }
    });
    suites.push(bloc(0xffffff3b, e.donnees()));
  }
  const corps = concat([...declarations, ...ombrages]);
  const fin = concat(suites);
  const tailleDeclarations = 12 + 24 + corps.length;
  const tete = new Uint8Array(24);
  const v = new DataView(tete.buffer);
  v.setUint32(8, tailleDeclarations, true); // version 0.0, profil de base
  v.setBigUint64(12, BigInt(tailleDeclarations + fin.length), true);
  v.setUint32(20, 106, true); // UTF-8
  return concat([bloc(0x00443355, tete), corps, fin]);
}

/* --- OBJ et STL ---------------------------------------------------------------------------------------------------- */

/**
 * Lit un fichier OBJ (polygones triangulés, groupes, couleurs Kd du fichier MTL s'il est fourni). Les OBJ ont presque
 * toujours l'axe Y vers le haut ; les visionneuses de PDF 3D, l'axe Z : yHaut redresse le modèle.
 */
export function lireObj(texte: string, mtl: string | null = null, yHaut = true): Modele3D {
  const kd = new Map<string, Couleur4>();
  let courant: string | null = null;
  for (const ligne of (mtl ?? "").split(/\r?\n/)) {
    const c = ligne.trim().split(/\s+/);
    if (c[0] === "newmtl" && c.length >= 2) courant = c.slice(1).join(" ");
    else if (c[0] === "Kd" && c.length >= 4 && courant !== null) {
      const v = c.slice(1, 4).map(Number);
      if (v.every(Number.isFinite)) kd.set(courant, [...v.map((x) => Math.min(1, Math.max(0, x))), 1] as Couleur4);
    } else if ((c[0] === "d" || c[0] === "Tr") && c.length >= 2 && courant !== null && kd.has(courant)) {
      const a = Number(c[1]);
      if (Number.isFinite(a)) kd.get(courant)![3] = c[0] === "d" ? a : 1 - a;
    }
  }
  const sommets: Point3[] = [];
  const groupes = new Map<string, { triangles: Triangle[]; couleurs: Couleur4[] }>();
  let groupe = "objet";
  let couleur = COULEUR_DEFAUT;
  for (const ligne of texte.split(/\r?\n/)) {
    const c = ligne.trim().split(/\s+/);
    if (c[0] === "v" && c.length >= 4) {
      const [x, y, z] = c.slice(1, 4).map(Number);
      sommets.push(yHaut ? [x, -z, y] : [x, y, z]);
    } else if ((c[0] === "o" || c[0] === "g") && c.length >= 2) groupe = c.slice(1).join(" ");
    else if (c[0] === "usemtl") couleur = kd.get(c.slice(1).join(" ")) ?? COULEUR_DEFAUT;
    else if (c[0] === "f" && c.length >= 4) {
      const indices = c.slice(1).map((f) => {
        const i = parseInt(f.split("/")[0], 10);
        return i > 0 ? i - 1 : sommets.length + i;
      });
      if (!groupes.has(groupe)) groupes.set(groupe, { triangles: [], couleurs: [] });
      const g = groupes.get(groupe)!;
      for (let k = 1; k < indices.length - 1; k++) {
        g.triangles.push([indices[0], indices[k], indices[k + 1]]);
        g.couleurs.push(couleur);
      }
    }
  }
  const pieces: Piece[] = [];
  for (const [nom, g] of groupes) {
    const valides = g.triangles.map((t, i) => [t, g.couleurs[i]] as const)
      .filter(([t]) => t.every((i) => Number.isInteger(i) && i >= 0 && i < sommets.length) && sommets[t[0]].every(Number.isFinite));
    pieces.push(compacter(nom, sommets, valides.map(([t]) => t), valides.map(([, c]) => c)));
  }
  return { pieces: pieces.filter((p) => p.triangles.length), remarques: [] };
}

/** Pièce ne gardant que les sommets utilisés par ses triangles. */
function compacter(nom: string, sommets: Point3[], triangles: Triangle[], couleurs: Couleur4[]): Piece {
  const nouveaux = new Map<number, number>();
  const propres: Point3[] = [];
  const t = triangles.map((tri) => tri.map((i) => {
    if (!nouveaux.has(i)) {
      nouveaux.set(i, propres.length);
      propres.push(sommets[i]);
    }
    return nouveaux.get(i)!;
  }) as Triangle);
  return { nom, sommets: propres, triangles: t, couleurs };
}

/** Lit un fichier STL binaire ou texte ; les sommets identiques sont fusionnés. */
export function lireStl(octets: Uint8Array): Modele3D {
  const triangles3: Point3[][] = [];
  const v = new DataView(octets.buffer, octets.byteOffset, octets.byteLength);
  const nombre = octets.length >= 84 ? v.getUint32(80, true) : -1;
  if (nombre >= 0 && octets.length === 84 + 50 * nombre) {
    for (let i = 0; i < nombre; i++) {
      const o = 84 + 50 * i + 12;
      triangles3.push([0, 1, 2].map((k) => [v.getFloat32(o + 12 * k, true), v.getFloat32(o + 12 * k + 4, true), v.getFloat32(o + 12 * k + 8, true)] as Point3));
    }
  } else {
    const texte = new TextDecoder("latin1").decode(octets);
    const points = [...texte.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])] as Point3);
    for (let i = 0; i + 2 < points.length; i += 3) triangles3.push(points.slice(i, i + 3));
  }
  const index = new Map<string, number>();
  const sommets: Point3[] = [], triangles: Triangle[] = [];
  for (const tri of triangles3) {
    if (!tri.every((p) => p.every(Number.isFinite))) continue;
    const coins = tri.map((p) => {
      const cle = p.map((c) => c.toFixed(6)).join();
      if (!index.has(cle)) {
        index.set(cle, sommets.length);
        sommets.push(p);
      }
      return index.get(cle)!;
    });
    if (new Set(coins).size === 3) triangles.push(coins as Triangle);
  }
  return { pieces: triangles.length ? [{ nom: "objet", sommets, triangles, couleurs: triangles.map(() => COULEUR_DEFAUT) }] : [], remarques: [] };
}

/** Textes OBJ et MTL du modèle (coordonnées du monde, axe Z vers le haut comme dans le PDF). */
export function ecrireObj(modele: Modele3D, nomMtl: string): { obj: string; mtl: string } {
  const obj = ["# Exporté par PDF Toolkit Web", `mtllib ${nomMtl}`];
  const mtl = ["# Couleurs du modèle"];
  const noms = new Map<string, string>();
  const n = (x: number) => String(Number(x.toPrecision(6)));
  let decalage = 1;
  for (const p of modele.pieces) {
    obj.push(`o ${p.nom.replace(/\s+/g, "_") || "objet"}`);
    for (const [x, y, z] of p.sommets) obj.push(`v ${n(x)} ${n(y)} ${n(z)}`);
    let courante: string | null = null;
    p.triangles.forEach(([i, j, k], f) => {
      const c = arrondi(p.couleurs[f]);
      const cle = c.join();
      if (!noms.has(cle)) {
        noms.set(cle, `couleur${noms.size + 1}`);
        mtl.push(`newmtl ${noms.get(cle)}`, `Kd ${c[0].toFixed(4)} ${c[1].toFixed(4)} ${c[2].toFixed(4)}`, `d ${c[3].toFixed(4)}`, "");
      }
      if (cle !== courante) {
        obj.push(`usemtl ${noms.get(cle)}`);
        courante = cle;
      }
      obj.push(`f ${i + decalage} ${j + decalage} ${k + decalage}`);
    });
    decalage += p.sommets.length;
  }
  return { obj: obj.join("\n") + "\n", mtl: mtl.join("\n") + "\n" };
}

/* --- Caméra -------------------------------------------------------------------------------------------------------- */

/**
 * Vue par défaut d'un modèle : matrice C2W du PDF et distance au centre de rotation. Construction identique à celle du
 * paquet LaTeX media9 : axes de la caméra = gauche, haut, visée. direction va du centre du modèle vers la caméra ; l'axe
 * Z du monde est vers le haut.
 */
export function cameraPour(modele: Modele3D, direction: Point3 = [-0.55, -1, 0.6], fov = 30): Vue3D {
  const [bas, haut] = bornes(modele);
  const centre: Point3 = [0, 1, 2].map((k) => (bas[k] + haut[k]) / 2) as Point3;
  const rayon = Math.max(1e-6, Math.hypot(haut[0] - bas[0], haut[1] - bas[1], haut[2] - bas[2]) / 2);
  const distance = (rayon / Math.sin((fov * Math.PI) / 360)) * 1.05;
  return { c2w: matriceC2W(centre, direction, distance), distance, fov };
}

export function matriceC2W(centre: Point3, direction: Point3, distance: number): number[] {
  const l = Math.hypot(...direction) || 1;
  const visee = direction.map((c) => -c / l) as Point3;
  let haut: Point3, gauche: Point3;
  if (Math.abs(visee[0]) + Math.abs(visee[1]) < 1e-9) {
    haut = visee[2] < 0 ? [0, 1, 0] : [0, -1, 0];
    gauche = [-1, 0, 0];
  } else {
    haut = [-visee[2] * visee[0], -visee[2] * visee[1], 1 - visee[2] * visee[2]];
    const nh = Math.hypot(...haut);
    haut = haut.map((c) => c / nh) as Point3;
    gauche = [visee[2] * haut[1] - visee[1] * haut[2], visee[0] * haut[2] - visee[2] * haut[0], visee[1] * haut[0] - visee[0] * haut[1]];
    const ng = Math.hypot(...gauche);
    gauche = gauche.map((c) => c / ng) as Point3;
  }
  const position = centre.map((c, k) => c - distance * visee[k]);
  return [...gauche, ...haut, ...visee, ...position];
}
