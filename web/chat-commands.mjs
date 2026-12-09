export const commands = {
  web: 'Cari di web', research: 'Riset dengan sumber',
  excel: 'Buat spreadsheet Excel', word: 'Buat dokumen Word',
  pdf: 'Buat dokumen PDF', powerpoint: 'Buat presentasi PowerPoint',
  html: 'Tampilkan pratinjau HTML', svg: 'Tampilkan pratinjau SVG', component: 'Buat komponen interaktif',
  skill: 'Usulkan SKILL.md untuk ditinjau',
};
export const commandNames = Object.keys(commands);
export const documents = { excel: 'xlsx', word: 'docx', pdf: 'pdf', powerpoint: 'pptx' };

export function parseCommand(content) {
  const match = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)[ \t]+([\s\S]+)$/i.exec(content.trim());
  return match ? { command: match[1].toLowerCase(), content: match[2].trim() } : { content };
}
