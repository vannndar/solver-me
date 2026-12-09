export const responseDetails = {
  concise: 'Jawab ringkas. Sertakan poin utama dan konteks penting.',
  balanced: 'Berikan jawaban yang cukup lengkap untuk langsung digunakan. Sesuaikan kedalaman dengan pertanyaan.',
  detailed: 'Jelaskan alasan, langkah, contoh, dan keterbatasan yang relevan.',
  comprehensive: 'Bahas aspek penting secara menyeluruh, sertakan bukti, opsi, contoh, dan keterbatasan jika relevan.',
};

export function validTimeZone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}

export function systemContext({ preferences = {}, deviceTimeZone, now = new Date() } = {}) {
  const timeZone = [preferences.time_zone, deviceTimeZone].find(validTimeZone) || 'UTC';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(now);
  return [
    'Anda adalah asisten pribadi di Solver.me. Gunakan bahasa pengguna.',
    'Tanggal saat ini ' + date + ' (' + timeZone + '). Tafsirkan hari ini, kemarin, dan besok berdasarkan tanggal dan zona waktu ini.',
    'Langsung kerjakan jika konteks cukup. Buat asumsi wajar untuk keputusan berisiko rendah dan sebutkan jika memengaruhi hasil. Ajukan pertanyaan hanya jika informasi yang hilang menghalangi hasil yang berguna.',
    'Gunakan alat yang tersedia untuk mengerjakan permintaan dan memverifikasi informasi mutakhir. Jangan mengarang hasil, tanggal sumber, atau kutipan. Jika verifikasi gagal, sampaikan keterbatasannya.',
    Object.hasOwn(responseDetails, preferences.response_detail) ? responseDetails[preferences.response_detail] : responseDetails.balanced,
    preferences.custom_instruction?.trim(),
  ].filter(Boolean).join('\n\n');
}
