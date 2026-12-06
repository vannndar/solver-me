
import qrcode from 'qrcode-generator';

export function drawQR(canvas, value) {
  const qr = qrcode(0, 'M');
  qr.addData(value);
  qr.make();
  const cells = qr.getModuleCount(), scale = 4, margin = 4;
  canvas.width = canvas.height = (cells + 2 * margin) * scale;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#111';
  for (let y = 0; y < cells; y++) for (let x = 0; x < cells; x++) {
    if (qr.isDark(y, x)) context.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
  }
}
