/**
 * Modèles 3D : codage U3D (aller-retour, cas limites du codage arithmétique), OBJ et STL, export OBJ, archive ZIP, et
 * annotations 3D d'un PDF (insertion, recherche, vue de l'auteur, retrait, enregistrement, annotation RichMedia). Aucun
 * fichier extérieur : les modèles et les PDF sont fabriqués ici. Le décodage de vrais fichiers U3D (paquet LaTeX media9)
 * a été comparé octet pour octet avec pdf3d.py de PDF Toolkit 2.
 */
import { describe, expect, it } from "vitest";
import * as mupdf from "mupdf";
import {
  cameraPour, ecrireObj, ecrireU3d, estPrc, estU3d, lireObj, lireStl, lireU3d, nombreTriangles, type Couleur4, type Modele3D, type Point3, type Triangle,
} from "../src/moteur/u3d";
import { donneesModele, insererModele, modeles3d, retirerModele, vueParDefaut } from "../src/moteur/modeles3d";
import { crc32, zip } from "../src/moteur/zip";
import { enregistrer } from "../src/moteur/document";

const ROUGE: Couleur4 = [0.9, 0.2, 0.2, 1], BLEU: Couleur4 = [0.2, 0.4, 0.9, 1], VERT: Couleur4 = [0.2, 0.8, 0.3, 0.5];

/** Cube unité : dessus et dessous rouges, côtés bleus. */
function cube(): Modele3D {
  const sommets: Point3[] = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
  const triangles: Triangle[] = quads.flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]] as Triangle[]);
  return { pieces: [{ nom: "cube", sommets, triangles, couleurs: triangles.map((_, i) => (i < 4 ? ROUGE : BLEU)) }], remarques: [] };
}

/** Grille de n × n carrés en vague, trois couleurs en alternance : beaucoup de triangles et de sommets. */
function grille(n: number): Modele3D {
  const sommets: Point3[] = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) sommets.push([x, y, Math.sin(x / 7) * Math.cos(y / 5)]);
  const triangles: Triangle[] = [], couleurs: Couleur4[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = y * (n + 1) + x;
    triangles.push([a, a + 1, a + n + 2], [a, a + n + 2, a + n + 1]);
    couleurs.push(...[ROUGE, BLEU, VERT].slice((x + y) % 3, (x + y) % 3 + 1), ...[BLEU, VERT, ROUGE].slice((x * y) % 3, (x * y) % 3 + 1));
  }
  return { pieces: [{ nom: "vague à « accents »", sommets, triangles, couleurs }], remarques: [] };
}

const f32 = (v: number) => Math.fround(v);

function memeModele(a: Modele3D, b: Modele3D) {
  expect(b.pieces.length).toBe(a.pieces.length);
  a.pieces.forEach((p, i) => {
    const q = b.pieces[i];
    expect(q.triangles).toEqual(p.triangles);
    expect(q.sommets.length).toBe(p.sommets.length);
    // + 0 : la matrice du nœud (l'identité) change -0 en +0, sans autre effet.
    p.sommets.forEach((s, k) => expect(q.sommets[k].map((x) => x + 0)).toEqual(s.map((x) => f32(x) + 0)));
    p.couleurs.forEach((c, k) => q.couleurs[k].forEach((v, j) => expect(v).toBeCloseTo(c[j], 4)));
  });
}

describe("format U3D", () => {
  it("encode puis relit un cube à l'identique (sommets, triangles, couleurs)", () => {
    const m = cube();
    const u3d = ecrireU3d(m);
    expect(estU3d(u3d)).toBe(true);
    expect(estPrc(u3d)).toBe(false);
    const relu = lireU3d(u3d);
    memeModele(m, relu);
    expect(relu.remarques).toEqual([]);
  });

  it("grand maillage : histogrammes divisés par deux et indices de sommets écrits sans compression", () => {
    // 33 800 triangles : le contexte des couleurs dépasse 0x1FFF symboles ; 17 161 sommets : plus que les 16 382
    // valeurs d'un contexte statique, les indices sont donc écrits en clair.
    const m = grille(130);
    expect(m.pieces[0].sommets.length).toBeGreaterThan(0x3ffe);
    const relu = lireU3d(ecrireU3d(m));
    memeModele(m, relu);
    expect(nombreTriangles(relu)).toBe(33800);
  });

  it("signale les niveaux de détail seulement quand des triangles manquent vraiment", () => {
    // Déclaration du maillage (bloc 0xFFFFFF31) du cube écrit ici : nom, index, attributs, 6 nombres (triangles,
    // positions…), 2 listes de shaders de 3 nombres, puis les résolutions minimale et maximale.
    const u3d = ecrireU3d(cube());
    const debut = u3d.findIndex((_, i) => u3d[i] === 0x31 && u3d[i + 1] === 0xff && u3d[i + 2] === 0xff && u3d[i + 3] === 0xff) + 12;
    const v = new DataView(u3d.buffer);
    const apresNom = debut + 2 + v.getUint16(debut, true);
    const triangles = apresNom + 8, minimum = apresNom + 8 + 4 * 6 + 4 + 4 * 6;
    expect(v.getUint32(triangles, true)).toBe(12);
    expect(v.getUint32(minimum, true)).toBe(8);
    // Résolution minimale nulle mais maillage de base complet (écrivain d'un article de physique réel) : rien à dire.
    v.setUint32(minimum, 0, true);
    expect(lireU3d(u3d).remarques).toEqual([]);
    // Le maillage complet annonce plus de triangles que la base n'en donne : le reste n'est pas décodé.
    v.setUint32(triangles, 20, true);
    expect(lireU3d(u3d).remarques[0]).toMatch(/plusieurs niveaux de détail/);
  });

  it("refuse un fichier abîmé sans boucler ni planter le navigateur", () => {
    const u3d = ecrireU3d(cube());
    expect(() => lireU3d(u3d.slice(0, u3d.length - 30))).toThrow();
    expect(() => lireU3d(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });
});

describe("OBJ et STL", () => {
  it("lit un OBJ : polygones découpés en triangles, indices négatifs, groupes, couleurs du .mtl, axe Y redressé", () => {
    const obj = "mtllib cube.mtl\r\no dessus\nv 0 0 0\nv 1 0 0\nv 1 0 1\nv 0 0 1\nusemtl rouge\nf 1/1/1 2/2/2 3/3/3 4/4/4\n" +
      "g pointe\nv 0.5 1 0.5\nusemtl translucide\nf -1 1 2\n";
    const mtl = "newmtl rouge\nKd 0.9 0.2 0.2\n\nnewmtl translucide\nKd 0 0 1\nd 0.25\n";
    const m = lireObj(obj, mtl);
    expect(m.pieces.map((p) => p.nom)).toEqual(["dessus", "pointe"]);
    expect(m.pieces[0].triangles).toEqual([[0, 1, 2], [0, 2, 3]]);
    expect(m.pieces[0].couleurs[0]).toEqual([0.9, 0.2, 0.2, 1]);
    expect(m.pieces[1].couleurs[0]).toEqual([0, 0, 1, 0.25]);
    // Y vers le haut dans l'OBJ, Z vers le haut dans le PDF : (x, y, z) → (x, -z, y).
    expect(m.pieces[1].sommets[0]).toEqual([0.5, -0.5, 1]);
    expect(lireObj(obj, null).pieces[0].couleurs[0]).toEqual([0.72, 0.72, 0.74, 1]);
  });

  it("lit un STL binaire et un STL texte, sommets identiques fusionnés", () => {
    const binaire = new Uint8Array(84 + 50 * 2);
    const v = new DataView(binaire.buffer);
    v.setUint32(80, 2, true);
    const coins = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
    coins.forEach((c, i) => c.forEach((x, k) => v.setFloat32(84 + 50 * Math.floor(i / 3) + 12 + 12 * (i % 3) + 4 * k, x, true)));
    const b = lireStl(binaire);
    expect(b.pieces[0].sommets.length).toBe(4);
    expect(b.pieces[0].triangles).toEqual([[0, 1, 2], [1, 3, 2]]);
    const texte = "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid t\n";
    expect(nombreTriangles(lireStl(new TextEncoder().encode(texte)))).toBe(1);
  });

  it("exporte en OBJ et MTL relisibles, couleurs comprises", () => {
    const { obj, mtl } = ecrireObj(cube(), "cube.mtl");
    expect(obj).toContain("mtllib cube.mtl");
    const relu = lireObj(obj, mtl, false);
    expect(nombreTriangles(relu)).toBe(12);
    expect(relu.pieces[0].couleurs[0]).toEqual(ROUGE);
    expect(relu.pieces[0].couleurs[11]).toEqual(BLEU);
  });

  it("caméra par défaut : axes orthonormés, visée vers le centre du modèle", () => {
    const v = cameraPour(cube());
    const [g, h, f, p] = [v.c2w.slice(0, 3), v.c2w.slice(3, 6), v.c2w.slice(6, 9), v.c2w.slice(9, 12)];
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
    for (const a of [g, h, f]) expect(dot(a, a)).toBeCloseTo(1, 9);
    expect(dot(g, h)).toBeCloseTo(0, 9);
    expect(dot(h, f)).toBeCloseTo(0, 9);
    expect(h[2]).toBeGreaterThan(0); // l'axe Z du monde est vers le haut
    p.forEach((x, k) => expect(x + v.distance! * f[k]).toBeCloseTo(0.5, 9));
  });
});

describe("archive ZIP", () => {
  it("CRC-32 et structure d'une archive stockée", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const contenu = new TextEncoder().encode("v 0 0 0\n");
    const z = zip([{ nom: "modèle.obj", octets: contenu }, { nom: "modèle.mtl", octets: new Uint8Array() }]);
    const v = new DataView(z.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    const nom = new TextEncoder().encode("modèle.obj");
    expect(new TextDecoder().decode(z.subarray(30, 30 + nom.length))).toBe("modèle.obj");
    expect([...z.subarray(30 + nom.length, 30 + nom.length + contenu.length)]).toEqual([...contenu]);
    const fin = z.length - 22;
    expect(v.getUint32(fin, true)).toBe(0x06054b50);
    expect(v.getUint16(fin + 10, true)).toBe(2);
    const central = v.getUint32(fin + 16, true);
    expect(v.getUint32(central, true)).toBe(0x02014b50);
  });
});

/* --- PDF ---------------------------------------------------------------------------------------------------------- */

function pdfVide(rotation: 0 | 90 = 0): mupdf.PDFDocument {
  const doc = new mupdf.PDFDocument();
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], rotation, {}, ""));
  return doc;
}

/** Aperçu PNG uni de la couleur donnée. */
function png(r: number, g: number, b: number): Uint8Array {
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 30], false);
  const p = pix.getPixels();
  for (let i = 0; i < p.length; i += 3) p.set([r, g, b], i);
  return pix.asPNG().slice();
}

function pixel(page: mupdf.Page, x: number, y: number): number[] {
  const pix = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const o = Math.round(y) * pix.getStride() + 3 * Math.round(x);
  return [...pix.getPixels().subarray(o, o + 3)];
}

const relire = (doc: mupdf.PDFDocument) => mupdf.Document.openDocument(doc.saveToBuffer("compress").asUint8Array().slice(), "application/pdf") as mupdf.PDFDocument;

describe("annotations 3D dans un PDF", () => {
  it("insère, retrouve après enregistrement, lit la vue de l'auteur, puis retire un modèle", () => {
    const m = cube();
    const u3d = ecrireU3d(m);
    const vue = cameraPour(m);
    const doc = pdfVide();
    insererModele(doc, 0, [100, 120, 400, 345], u3d, "U3D", png(200, 30, 30), vue, "Dé à « jouer »");
    const relu = relire(doc);
    const liste = modeles3d(relu);
    expect(liste).toHaveLength(1);
    const info = liste[0];
    expect(info).toMatchObject({ page: 0, format: "U3D", nom: "Dé à « jouer »", taille: u3d.length, type: "3D" });
    info.rect.forEach((v, i) => expect(v).toBeCloseTo([100, 120, 400, 345][i], 3));
    expect([...donneesModele(relu, info.flux)]).toEqual([...u3d]);
    const v = vueParDefaut(relu, info)!;
    v.c2w.forEach((x, i) => expect(x).toBeCloseTo(vue.c2w[i], 5));
    expect(v.distance).toBeCloseTo(vue.distance!, 5);
    // L'aperçu est dessiné à la place du modèle par les lecteurs sans 3D.
    expect(pixel(relu.loadPage(0), 250, 230)).toEqual([200, 30, 30]);
    expect(pixel(relu.loadPage(0), 50, 50)).toEqual([255, 255, 255]);
    expect(relu.getVersion()).toBeGreaterThanOrEqual(16);
    retirerModele(relu, 0, info.annot);
    expect(modeles3d(relu)).toEqual([]);
    expect(modeles3d(relire(relu))).toEqual([]);
  });

  it("le modèle survit à l'enregistrement compressé (sans perte et forte) et protégé par mot de passe", () => {
    const doc = pdfVide();
    const u3d = ecrireU3d(grille(20));
    insererModele(doc, 0, [100, 100, 300, 250], u3d, "U3D", png(10, 120, 10), cameraPour(grille(20)), "vague");
    for (const compression of ["sans-perte", "forte"] as const) {
      const { octets } = enregistrer(doc, { compression, motDePasse: compression === "forte" ? "secret" : null });
      const relu = mupdf.Document.openDocument(octets, "application/pdf") as mupdf.PDFDocument;
      if (relu.needsPassword()) relu.authenticatePassword("secret");
      const [info] = modeles3d(relu);
      expect(info?.nom).toBe("vague");
      expect([...donneesModele(relu, info.flux)]).toEqual([...u3d]);
      expect(vueParDefaut(relu, info)).not.toBeNull();
    }
  });

  it("page pivotée : l'emplacement reste celui de la page affichée", () => {
    const doc = pdfVide(90);
    insererModele(doc, 0, [50, 60, 250, 210], ecrireU3d(cube()), "U3D", png(0, 0, 255), null, "x");
    const [info] = modeles3d(relire(doc));
    info.rect.forEach((v, i) => expect(v).toBeCloseTo([50, 60, 250, 210][i], 3));
    expect(vueParDefaut(relire(doc), info)).toBeNull(); // sans vue : le lecteur cadre le modèle lui-même
  });

  it("trouve un modèle dans une annotation RichMedia (paquet media9) et sa vue", () => {
    const doc = pdfVide();
    const u3d = ecrireU3d(cube());
    const fichier = doc.addStream(u3d, {});
    const spec = doc.addObject({ Type: "Filespec", F: "(cube.u3d)", UF: "(cube.u3d)", EF: { F: fichier } });
    const video = doc.addObject({ Type: "Filespec", F: "(clip.mp4)", EF: { F: doc.addStream(new Uint8Array([0, 0, 0, 0x18]), {}) } });
    const c2w = [-1, 0, 0, 0, 0, 1, 0, 1, 0, 0, -27, 0];
    const annot = doc.addObject({
      Type: "Annot", Subtype: "RichMedia", Rect: [100, 500, 300, 700],
      RichMediaContent: {
        Assets: { Names: ["(cube.u3d)", spec, "(clip.mp4)", video] },
        Configurations: [{ Type: "RichMediaConfiguration", Subtype: "3D", Instances: [{ Subtype: "3D", Asset: spec }] }],
        Views: [{ Type: "3DView", MS: "M", C2W: c2w, CO: 27 }],
      },
    });
    doc.findPage(0).put("Annots", [annot]);
    const liste = modeles3d(relire(doc));
    expect(liste.map((m) => [m.nom, m.format, m.type])).toEqual([["cube.u3d", "U3D", "RichMedia"]]);
    expect(liste[0].rect.map(Math.round)).toEqual([100, 142, 300, 342]); // y vers le bas : 842 - 700, 842 - 500
    const v = vueParDefaut(relire(doc), liste[0])!;
    expect(v.c2w).toEqual(c2w);
    expect(v.distance).toBe(27);
  });
});
