import { createRequire } from 'node:module';
import { CodexOAuthError } from './codex/errors.mjs';

const office = 'application/vnd.openxmlformats-officedocument.';
export const documentFormats = {
  xlsx: office + 'spreadsheetml.sheet', docx: office + 'wordprocessingml.document',
  pptx: office + 'presentationml.presentation', pdf: 'application/pdf',
};
const invalid = () => new CodexOAuthError(422, 'Struktur dokumen dari model tidak valid.', 'DOCUMENT_INVALID');
const string = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\0-\x08\x0B\x0C\x0E-\x1F]/.test(value);
const cell = value => value === null || typeof value === 'boolean' || Number.isFinite(value) || string(value, 2000) || value === '';
const require = createRequire(import.meta.url);

export function documentPlan(format) {
  const schema = format === 'xlsx'
    ? '{"title":"Judul","sheets":[{"name":"Data","rows":[["Label","Nilai"],["Contoh",10]]}]}'
    : '{"title":"Judul","sections":[{"heading":"Judul bagian","paragraphs":["Isi bagian"]}]}';
  return 'Buat dokumen ' + format + ' yang diminta. Setelah satu kalimat ringkas, sertakan tepat satu blok kode solver-file berisi JSON dengan struktur ' +
    schema + '. Isi data nyata dari konteks atau tandai data ilustrasi. Jangan mengarang fakta atau menulis tautan unduhan. Sistem membuat file setelah blok JSON yang valid.';
}

export async function createDocument(format, answer, signal) {
  const block = /^[ \t]*```solver-file[^\S\r\n]*\r?\n([\s\S]*?)^[ \t]*```[^\S\r\n]*$/m.exec(answer);
  let spec;
  try { spec = JSON.parse(block?.[1]); } catch { throw invalid(); }
  if (!Object.hasOwn(documentFormats, format) || !string(spec?.title, 120)) throw invalid();
  signal?.throwIfAborted();
  let bytes, extracted;
  if (format === 'xlsx') {
    if (!validSheets(spec.sheets)) throw invalid();
    const { default: writeExcelFile } = await import('write-excel-file/node');
    bytes = await writeExcelFile(spec.sheets.map(sheet => ({
      sheet: sheet.name,
      data: sheet.rows.map((row, index) => row.map(value => index === 0 && value !== null ? { value, fontWeight: 'bold' } : value)),
      columns: Array.from({ length: Math.max(...sheet.rows.map(row => row.length)) }, () => ({ width: 24 })),
      stickyRowsCount: 1,
    }))).toBuffer();
    extracted = spec.sheets.map(sheet => sheet.name + '\n' + sheet.rows.map(row => row.join('\t')).join('\n')).join('\n\n');
  } else {
    if (!validSections(spec.sections)) throw invalid();
    const lines = [spec.title, ...spec.sections.flatMap(section => [section.heading, ...section.paragraphs])];
    extracted = lines.join('\n\n');
    if (format === 'docx') {
      const { Document, Paragraph, HeadingLevel, Packer } = await import('docx');
      const children = [new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE })];
      for (const section of spec.sections) {
        children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
        for (const paragraph of section.paragraphs) children.push(new Paragraph(paragraph));
      }
      bytes = await Packer.toBuffer(new Document({ title: spec.title, sections: [{ children }] }));
    } else if (format === 'pptx') {
      // The package's CommonJS entry works in Vercel's traced Node function.
      const Presentation = require('pptxgenjs');
      const deck = new Presentation();
      deck.layout = 'LAYOUT_WIDE';
      deck.title = spec.title;
      deck.addSlide().addText(spec.title, { x: 1, y: 2.5, w: 11.3, h: 2, fontSize: 36, bold: true, margin: 0 });
      for (const section of spec.sections) {
        // Split long sections across slides so the generated text stays readable.
        const paragraphs = section.paragraphs.flatMap(paragraph => paragraph.match(/[\s\S]{1,420}/g) || []);
        for (let index = 0; index < paragraphs.length; index += 3) {
          const slide = deck.addSlide();
          slide.addText(section.heading, { x: .7, y: .55, w: 12, h: .9, fontSize: 26, bold: true, fit: 'shrink' });
          slide.addText(paragraphs.slice(index, index + 3).join('\n\n'),
            { x: .75, y: 1.55, w: 11.8, h: 5.3, fontSize: 18, valign: 'top', fit: 'shrink' });
        }
      }
      bytes = Buffer.from(await deck.write({ outputType: 'nodebuffer', compression: true }));
    } else {
      bytes = await writePdf(spec.title, lines);
    }
  }
  signal?.throwIfAborted();
  const name = spec.title.replace(/[<>:"/\\|?*\r\n\t]/g, ' ').trim().slice(0, 115) || 'Dokumen';
  return { name: name + '.' + format, format: documentFormats[format], bytes, extracted: extracted.slice(0, 60_000),
    text: (answer.slice(0, block.index) + answer.slice(block.index + block[0].length)).trim() || 'Dokumen selesai dibuat.' };
}

function validSheets(sheets) {
  if (!Array.isArray(sheets) || sheets.length < 1 || sheets.length > 6) return false;
  const names = new Set();
  return sheets.every(sheet => {
    if (!string(sheet?.name, 31) || /[\\/*?:\[\]]|^'|'$/.test(sheet.name) || names.has(sheet.name.toLowerCase()) ||
      !Array.isArray(sheet.rows) || sheet.rows.length < 1 || sheet.rows.length > 250) return false;
    names.add(sheet.name.toLowerCase());
    return sheet.rows.every(row => Array.isArray(row) && row.length > 0 && row.length <= 20 && row.every(cell));
  });
}

function validSections(sections) {
  return Array.isArray(sections) && sections.length > 0 && sections.length <= 20 && sections.every(section =>
    string(section?.heading, 160) && Array.isArray(section.paragraphs) && section.paragraphs.length > 0 &&
    section.paragraphs.length <= 10 && section.paragraphs.every(value => string(value, 2000)));
}

async function writePdf(title, paragraphs) {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  let page, y = 0;
  for (const paragraph of paragraphs) {
    // shortcut: use Helvetica for Latin text, embed a Unicode font when more scripts are supported.
    const text = [...paragraph].map(char => supported.has(char.codePointAt(0)) || char === '\n' ? char : '?').join('');
    for (const line of text.split('\n').flatMap(line => line.match(/.{1,85}(?:\s|$)|.{1,85}/g) || [''])) {
      if (y < 60) { page = pdf.addPage([595, 842]); y = 784; }
      page.drawText(line, { x: 48, y, font, size: 11, maxWidth: 499, lineHeight: 12 });
      y -= 23;
    }
    y -= 8;
  }
  return Buffer.from(await pdf.save());
}
