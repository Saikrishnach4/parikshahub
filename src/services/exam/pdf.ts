// Renders one admit card PDF: photo, centre, shift, seat and a QR code that
// anyone can scan to check the card is still valid.
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface CardContent {
  cardId: string;
  version: number;
  rollNo: string;
  name: string;
  centreName: string;
  centreCode: string;
  district: string;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
  verifyUrl: string;
  photo?: Buffer;
}

export const SHIFT_TIMES: Record<number, string> = {
  1: 'Day 1, 09:30 - 12:00 IST',
  2: 'Day 1, 14:30 - 17:00 IST',
  3: 'Day 2, 09:30 - 12:00 IST',
};

export async function renderAdmitCard(c: CardContent): Promise<Buffer> {
  const qr = await QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 160 });
  const doc = new PDFDocument({ size: 'A5', margin: 36 });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.fontSize(14).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(11).text('Combined Recruitment Examination 2026 - Admit Card', { align: 'center' }).moveDown();
  doc.fontSize(10);
  doc.text(`Roll number: ${c.rollNo}`);
  doc.text(`Name: ${c.name}`);
  doc.text(`Centre: ${c.centreName} (${c.centreCode}), district ${c.district}`);
  doc.text(`Shift ${c.shift}: ${SHIFT_TIMES[c.shift] ?? ''}`);
  doc.text(`Seat: ${c.seatNo}${c.groundFloor ? ' (ground floor)' : ''}`);
  doc.text(`Card version ${c.version}. Only the latest version is valid.`);
  doc.moveDown().text('Scan the QR code to check this card is valid.');
  if (c.photo && c.photo.length > 0) {
    try {
      doc.image(c.photo, 300, 110, { width: 80 });
    } catch {
      doc.rect(300, 110, 80, 100).stroke().text('Photo', 320, 150);
    }
  } else {
    doc.rect(300, 110, 80, 100).stroke().text('Photo', 320, 150);
  }
  doc.image(qr, 36, 300, { width: 120 });
  doc.fontSize(7).text(c.cardId, 36, 425);
  doc.end();
  return done;
}
