// Modèles 3D dans un vrai navigateur (Chromium sans fenêtre, par Playwright), sur le site construit : insertion d'un
// cube OBJ avec ses couleurs (.mtl) par le menu Outils, placement, clic sur le modèle dans la page, affichage en relief
// et rotation à la souris, téléchargement du fichier U3D et de l'OBJ (archive ZIP), Ctrl+Z, enregistrement du PDF puis
// réouverture, dépôt d'un STL sur le document, et la fenêtre sur téléphone. Le PDF enregistré est relu avec MuPDF, et
// aucune requête ne doit quitter le site. Captures et fichiers dans dist/essai-3d/.
// Lancer après « npm run build » : node scripts/essai-3d.mjs
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";

const racine = path.resolve(import.meta.dirname, "..");
const sortie = path.join(racine, "dist", "essai-3d");
fs.mkdirSync(sortie, { recursive: true });
const PORT = 4183;

const verifier = (condition, message) => {
  if (!condition) throw new Error(message);
};

/* --- Fichiers d'essai, tous fabriqués ici --------------------------------------------------------------------- */

function pdfExemple() {
  const doc = new mupdf.PDFDocument();
  const helv = doc.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { H: helv } }, "BT /H 18 Tf 72 760 Td (Page d'essai des modeles 3D) Tj ET"));
  return doc.saveToBuffer("compress").asUint8Array().slice();
}

const fichiers = {
  obj: path.join(sortie, "cube.obj"),
  mtl: path.join(sortie, "cube.mtl"),
  stl: path.join(sortie, "pyramide.stl"),
};
// Cube : dessus et dessous rouges, côtés bleus (Y vers le haut, comme la plupart des OBJ).
fs.writeFileSync(fichiers.obj, "mtllib cube.mtl\no cube\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv 0 0 1\nv 1 0 1\nv 1 1 1\nv 0 1 1\n" +
  "usemtl rouge\nf 4 3 7 8\nf 1 5 6 2\nusemtl bleu\nf 1 2 3 4\nf 5 8 7 6\nf 2 6 7 3\nf 1 4 8 5\n");
fs.writeFileSync(fichiers.mtl, "newmtl rouge\nKd 0.9 0.15 0.15\nnewmtl bleu\nKd 0.15 0.35 0.9\n");
const sommet = (x, y, z) => `vertex ${x} ${y} ${z}\n`;
const facette = (a, b, c) => `facet normal 0 0 0\nouter loop\n${sommet(...a)}${sommet(...b)}${sommet(...c)}endloop\nendfacet\n`;
const [p0, p1, p2, p3, s] = [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [1, 1, 2]];
fs.writeFileSync(fichiers.stl, `solid pyramide\n${facette(p0, p2, p1)}${facette(p0, p3, p2)}${facette(p0, p1, s)}${facette(p1, p2, s)}${facette(p2, p3, s)}${facette(p3, p0, s)}endsolid pyramide\n`);

/** Les annotations 3D d'un PDF enregistré : type, format du fichier 3D, présence de l'image et de la vue. */
function annotations3d(octets) {
  const doc = mupdf.Document.openDocument(octets, "application/pdf").asPDF();
  const r = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const annots = doc.findPage(p).get("Annots");
    if (!annots.isArray()) continue;
    for (let i = 0; i < annots.length; i++) {
      const a = annots.get(i);
      if (a.get("Subtype").asName?.() !== "3D") continue;
      const flux = a.get("3DD");
      const donnees = flux.isStream() ? flux.readStream().asUint8Array().slice(0, 4) : new Uint8Array();
      r.push({
        page: p, format: flux.get("Subtype").asName(), magique: String.fromCharCode(...donnees),
        apercu: a.get("AP").isDictionary(), vue: flux.get("VA").isArray(), nom: a.get("Contents").asString(),
      });
    }
  }
  return r;
}

/* --- Le navigateur ------------------------------------------------------------------------------------------ */

const serveur = spawn(process.execPath, [path.join(racine, "node_modules/vite/bin/vite.js"), "preview", "--port", String(PORT), "--strictPort"], { cwd: racine, stdio: "pipe" });
await new Promise((ok, ko) => {
  serveur.stdout.on("data", (d) => String(d).includes(String(PORT)) && ok());
  serveur.on("exit", ko);
  setTimeout(() => ko(new Error("serveur muet")), 20000);
});

const erreurs = [];
const externes = [];
const bilan = [];
const surveiller = (contexte, nom) => {
  contexte.on("request", (r) => {
    const u = new URL(r.url());
    if ((u.protocol === "http:" || u.protocol === "https:") && u.host !== `localhost:${PORT}`) externes.push(`${nom} : ${r.url()}`);
  });
  contexte.on("page", (page) => {
    page.on("pageerror", (e) => erreurs.push(`${nom} : ${e.message}`));
    page.on("console", (m) => m.type() === "error" && erreurs.push(`${nom} console : ${m.text()}`));
  });
};

async function deposer(page, octets, nom, type) {
  await page.evaluate(([o, n, t]) => {
    const f = new File([new Uint8Array(o)], n, { type: t });
    const dt = new DataTransfer();
    dt.items.add(f);
    for (const e of ["dragenter", "dragover", "drop"]) window.dispatchEvent(new DragEvent(e, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, [[...octets], nom, type]);
}

async function ouvrirPdf(page, octets, nom = "essai-3d.pdf") {
  await page.goto(`http://localhost:${PORT}/`);
  await page.getByText("Prêt. Ouvrez ou déposez un PDF.").waitFor({ timeout: 30000 });
  await deposer(page, octets, nom, "application/pdf");
  await page.waitForFunction(() => document.querySelector(".page canvas.rendu")?.width > 100);
}

/** Pixels du canevas 3D : nombre de pixels rouges et bleus, et une empreinte de l'image. */
async function pixels3d(page) {
  return page.evaluate(() => {
    const c = document.querySelector("canvas.vue3d");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let rouges = 0, bleus = 0, empreinte = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 200) continue;
      if (d[i] > 120 && d[i + 2] < 90) rouges++;
      if (d[i + 2] > 120 && d[i] < 90) bleus++;
      empreinte = (empreinte * 31 + d[i] + 7 * d[i + 1] + 13 * d[i + 2]) % 1000000007;
    }
    return { rouges, bleus, empreinte, largeur: c.width, hauteur: c.height };
  });
}

async function telecharger(page, bouton, nom) {
  const [t] = await Promise.all([page.waitForEvent("download"), bouton.click()]);
  const fichier = path.join(sortie, nom ?? t.suggestedFilename());
  await t.saveAs(fichier);
  return { nom: t.suggestedFilename(), octets: fs.readFileSync(fichier) };
}

const navigateur = await chromium.launch();
try {
  /* Ordinateur */
  const contexte = await navigateur.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true, locale: "fr-FR" });
  surveiller(contexte, "ordinateur");
  await contexte.addInitScript(() => {
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  });
  const page = await contexte.newPage();
  await ouvrirPdf(page, pdfExemple());

  await page.getByRole("button", { name: "Outils" }).click();
  const [choix] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menuitem", { name: "Insérer un modèle 3D…" }).click()]);
  verifier(choix.isMultiple(), "la fenêtre de choix devrait accepter le .obj et son .mtl ensemble");
  await choix.setFiles([fichiers.obj, fichiers.mtl]);
  const boite = page.locator(".placement");
  await boite.waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(sortie, "ordinateur-placement.png") });
  await boite.getByRole("button", { name: "Valider" }).click();
  await page.locator(".etat .message.succes", { hasText: "Modèle 3D ajouté" }).waitFor({ timeout: 30000 });
  const zone = page.locator(".modele3d");
  await zone.waitFor({ timeout: 15000 });
  bilan.push("Cube OBJ inséré par le menu Outils, avec ses couleurs");

  await zone.click();
  const fenetre = page.getByRole("dialog", { name: "Modèles 3D du document" });
  await fenetre.waitFor();
  await page.waitForTimeout(500);
  const avant = await pixels3d(page);
  verifier(avant.rouges > 2000 && avant.bleus > 2000, `le cube devrait être dessiné en rouge et bleu : ${JSON.stringify(avant)}`);
  await page.screenshot({ path: path.join(sortie, "ordinateur-fenetre-3d.png") });
  const cadre = await page.locator("canvas.vue3d").boundingBox();
  await page.mouse.move(cadre.x + cadre.width / 2, cadre.y + cadre.height / 2);
  await page.mouse.down();
  await page.mouse.move(cadre.x + cadre.width / 2 + 140, cadre.y + cadre.height / 2 + 70, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const apres = await pixels3d(page);
  verifier(apres.empreinte !== avant.empreinte, "le modèle devrait avoir tourné");
  await page.screenshot({ path: path.join(sortie, "ordinateur-fenetre-3d-tourne.png") });
  await page.locator("canvas.vue3d").dblclick();
  await page.waitForTimeout(300);
  verifier((await pixels3d(page)).empreinte === avant.empreinte, "le double-clic devrait rendre la vue d'origine");
  bilan.push(`Affichage en relief : ${avant.rouges} pixels rouges, ${avant.bleus} bleus ; rotation et retour à la vue d'origine`);

  const u3d = await telecharger(page, fenetre.getByRole("button", { name: "Télécharger le fichier" }));
  verifier(u3d.nom === "cube.u3d" && u3d.octets.subarray(0, 4).toString("latin1") === "U3D\0", `fichier U3D attendu : ${u3d.nom}`);
  const obj = await telecharger(page, fenetre.getByRole("button", { name: "Télécharger en OBJ" }));
  const texteZip = obj.octets.toString("latin1");
  verifier(obj.nom === "cube-obj.zip" && texteZip.startsWith("PK") && texteZip.includes("cube.obj") && texteZip.includes("cube.mtl") && texteZip.includes("Kd 0.9000 0.1500 0.1500"),
    "l'archive OBJ devrait contenir cube.obj et cube.mtl avec le rouge du cube");
  bilan.push(`Téléchargements : ${u3d.nom} (${u3d.octets.length} octets), ${obj.nom}`);
  await fenetre.getByRole("button", { name: "Fermer" }).last().click();

  await page.keyboard.press("Control+z");
  await page.locator(".etat .message", { hasText: "Annulé" }).waitFor();
  await page.waitForTimeout(300);
  verifier((await page.locator(".modele3d").count()) === 0, "Ctrl+Z devrait retirer le modèle inséré");
  await page.keyboard.press("Control+y");
  await page.locator(".modele3d").waitFor({ timeout: 15000 });
  bilan.push("Ctrl+Z retire le modèle, Ctrl+Y le remet");

  await page.keyboard.press("Control+s");
  const dialogue = page.getByRole("dialog", { name: "Enregistrer" });
  await dialogue.waitFor();
  await dialogue.getByRole("radio", { name: /Ne pas compresser/ }).check();
  const enregistre = await telecharger(page, dialogue.getByRole("button", { name: "Enregistrer" }), "avec-cube.pdf");
  const annots = annotations3d(enregistre.octets);
  verifier(annots.length === 1 && annots[0].format === "U3D" && annots[0].magique === "U3D\0" && annots[0].apercu && annots[0].vue && annots[0].nom === "cube",
    `le PDF enregistré devrait contenir l'annotation 3D : ${JSON.stringify(annots)}`);
  bilan.push(`PDF enregistré : ${JSON.stringify(annots[0])}`);

  await ouvrirPdf(page, enregistre.octets, "avec-cube.pdf");
  await page.locator(".etat .message.succes", { hasText: "1 modèle 3D" }).waitFor();
  await deposer(page, fs.readFileSync(fichiers.stl), "pyramide.stl", "");
  await page.locator(".placement").waitFor({ timeout: 30000 });
  await page.locator(".placement").getByRole("button", { name: "Valider" }).click();
  await page.locator(".etat .message.succes", { hasText: "Modèle 3D ajouté" }).waitFor({ timeout: 30000 });
  await page.getByRole("button", { name: "Outils" }).click();
  await page.getByRole("menuitem", { name: "Modèles 3D du document…" }).click();
  await fenetre.waitFor();
  verifier((await fenetre.getByRole("option").count()) === 2, "la fenêtre devrait lister le cube et la pyramide");
  await fenetre.getByRole("option", { name: /pyramide/ }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(sortie, "ordinateur-pyramide.png") });
  await fenetre.getByRole("button", { name: "Retirer du document" }).click();
  await page.getByRole("dialog", { name: "Retirer le modèle 3D" }).getByRole("button", { name: "Retirer" }).click();
  await page.locator(".etat .message.succes", { hasText: "Modèle 3D retiré" }).waitFor();
  await fenetre.getByRole("option").nth(1).waitFor({ state: "detached", timeout: 10000 });
  verifier((await fenetre.getByRole("option").count()) === 1, "après retrait, il ne devrait rester que le cube");
  bilan.push("PDF rouvert : modèle reconnu ; STL déposé et inséré ; retrait d'un modèle depuis la fenêtre");
  await contexte.close();

  /* Téléphone */
  const mobile = await navigateur.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, acceptDownloads: true, locale: "fr-FR" });
  surveiller(mobile, "téléphone");
  const tel = await mobile.newPage();
  await ouvrirPdf(tel, enregistre.octets, "avec-cube.pdf");
  await tel.locator(".modele3d").first().tap();
  await tel.getByRole("dialog", { name: "Modèles 3D du document" }).waitFor();
  await tel.waitForTimeout(500);
  const surTel = await pixels3d(tel);
  verifier(surTel.rouges > 1000 && surTel.bleus > 1000, `le cube devrait aussi s'afficher sur téléphone : ${JSON.stringify(surTel)}`);
  await tel.screenshot({ path: path.join(sortie, "telephone-fenetre-3d.png") });
  bilan.push(`Téléphone : fenêtre ouverte d'un toucher, canevas ${surTel.largeur} × ${surTel.hauteur}`);
  await mobile.close();
} finally {
  await navigateur.close();
  serveur.kill();
}

console.log(bilan.join("\n"));
if (externes.length) {
  console.log("Requêtes hors du site :\n" + externes.join("\n"));
  process.exitCode = 1;
}
if (erreurs.length) {
  console.log("Erreurs de la page :\n" + erreurs.join("\n"));
  process.exitCode = 1;
}
console.log("Captures et fichiers dans", sortie);
