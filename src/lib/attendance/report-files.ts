/** The attendance report as an Excel sheet or a landscape PDF. */

import * as XLSX from "xlsx";
import { PDFDocument, StandardFonts, rgb, type PDFFont } from "pdf-lib";
import { REPORT_COLUMNS, type ReportColumn, type ReportRow } from "./report";

export type ReportFile = { title: string; period: string; totals: string; columns: ReportColumn[]; rows: ReportRow[] };

const column = (key: ReportColumn) => REPORT_COLUMNS.find((c) => c.key === key)!;

export function reportXlsx(r: ReportFile): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet([
    [r.title],
    [r.period],
    [r.totals],
    [],
    r.columns.map((k) => column(k).label),
    ...r.rows.map((row) => r.columns.map((k) => row[k])),
  ]);
  sheet["!cols"] = r.columns.map((k) => ({ wch: Math.round(column(k).width * 10) }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Attendance");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** The standard PDF fonts only cover Western characters. */
const printable = (s: string) => s.replace(/[‐-―]/g, "-").replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");

/** Break a cell into lines that fit its width; a single long word is cut. */
function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of printable(text).split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    while (word.length > 1 && font.widthOfTextAtSize(word, size) > width) {
      let cut = word.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > width) cut--;
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    line = word;
  }
  lines.push(line);
  return lines;
}

export async function reportPdf(r: ReportFile): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(printable(`${r.title} - ${r.period}`));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 842;
  const H = 595;
  const M = 22;
  const size = r.columns.length > 12 ? 6 : r.columns.length > 8 ? 7 : 8;
  const lineHeight = size + 2;
  const weight = r.columns.reduce((n, k) => n + column(k).width, 0);
  const widths = r.columns.map((k) => (column(k).width / weight) * (W - 2 * M));
  const ink = rgb(0.1, 0.1, 0.12);
  const rule = rgb(0.82, 0.82, 0.84);

  let page = doc.addPage([W, H]);
  let y = H - M;

  const drawRow = (cells: string[], f: PDFFont, shade = false) => {
    const wrapped = cells.map((c, i) => wrap(c, f, size, widths[i] - 5));
    const height = Math.max(...wrapped.map((w) => w.length)) * lineHeight + 4;
    if (shade) page.drawRectangle({ x: M, y: y - height, width: W - 2 * M, height, color: rgb(0.93, 0.93, 0.95) });
    let x = M;
    wrapped.forEach((lines, i) => {
      lines.forEach((l, n) => page.drawText(l, { x: x + 2, y: y - 2 - size - n * lineHeight, size, font: f, color: ink }));
      x += widths[i];
    });
    y -= height;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.4, color: rule });
  };
  const header = () => drawRow(r.columns.map((k) => column(k).label), bold, true);

  page.drawText(printable(r.title), { x: M, y: y - 13, size: 13, font: bold, color: ink });
  y -= 18;
  page.drawText(printable(`${r.period}      ${r.totals}`), { x: M, y: y - 9, size: 9, font, color: ink });
  y -= 18;
  header();
  for (const row of r.rows) {
    const cells = r.columns.map((k) => row[k]);
    const need = Math.max(...cells.map((c, i) => wrap(c, font, size, widths[i] - 5).length)) * lineHeight + 4;
    if (y - need < M + 14) {
      page = doc.addPage([W, H]);
      y = H - M;
      header();
    }
    drawRow(cells, font);
  }
  doc.getPages().forEach((p, i, all) => p.drawText(`Page ${i + 1} of ${all.length}`, { x: W - M - 60, y: 10, size: 7, font, color: ink }));
  return doc.save();
}
