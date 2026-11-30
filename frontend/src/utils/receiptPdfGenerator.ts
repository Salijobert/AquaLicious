import { ROBOTO_REGULAR_B64 } from '../assets/fonts/robotoBase64.js';

export interface ReceiptPdfItem {
  product_name: string;
  sku?: string;
  quantity?: number;
  qty?: number;
  unit_price: number | string;
  subtotal: number | string;
}

export interface ReceiptPdfData {
  receipt_number?: string;
  order_number: string;
  order_date?: string;
  created_at?: string;
  placed_at?: string;
  completed_at?: string | null;
  customer?: string;
  customer_name?: string;
  customer_username?: string;
  fulfillment?: 'PICKUP' | 'DELIVERY' | 'WALK_IN_POS' | string;
  address?: string | null;
  delivery_address?: string | null;
  payment_method?: string;
  payment_status?: string;
  order_status?: string;
  reference_number?: string | null;
  items: ReceiptPdfItem[];
  subtotal?: number | string;
  discount?: number | string;
  tax?: number | string;
  total: number | string;
  cash_tendered?: number | string | null;
  change_due?: number | string | null;
}

export function formatManilaDateTime(isoOrDateString?: string | null): string {
  if (!isoOrDateString) return '—';
  const d = new Date(isoOrDateString);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

function formatAmount(val: number | string | undefined | null): string {
  const n = typeof val === 'number' ? val : parseFloat(String(val || '0').replace(/[^0-9.-]/g, ''));
  return isNaN(n) ? '0.00' : n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Generates an official, publication-quality A5 PDF receipt using jsPDF and embedded Roboto font with U+20B1 (₱).
 */
export async function generateReceiptPdf(receipt: ReceiptPdfData): Promise<Blob> {
  const { jsPDF } = await import('jspdf');

  // A5 portrait dimensions in millimeters: 148 x 210 mm
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a5',
    compress: true
  });

  // Register Roboto Regular font with Philippine Peso (₱ / U+20B1)
  doc.addFileToVFS('Roboto-Regular.ttf', ROBOTO_REGULAR_B64);
  doc.addFont('Roboto-Regular.ttf', 'Roboto', 'normal');
  doc.setFont('Roboto', 'normal');

  const pageWidth = 148;
  const pageHeight = 210;
  const marginLeft = 14;
  const marginRight = 14;
  const contentWidth = pageWidth - marginLeft - marginRight; // 120mm
  const marginBottom = 18;

  let y = 14;

  const drawHeader = () => {
    // Brand title
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(16);
    doc.setTextColor(11, 61, 145); // #0b3d91
    doc.text('AquaLicious', pageWidth / 2, y, { align: 'center' });
    y += 5;

    // Station tagline
    doc.setFontSize(8.5);
    doc.setTextColor(80, 95, 115);
    doc.text('Water Refilling Station & Delivery', pageWidth / 2, y, { align: 'center' });
    y += 4;

    doc.setFontSize(7.5);
    doc.setTextColor(120, 130, 145);
    doc.text('Angeles City, Pampanga · Customer Support: 0917-123-4567', pageWidth / 2, y, { align: 'center' });
    y += 4.5;

    // Divider line
    doc.setDrawColor(200, 215, 230);
    doc.setLineWidth(0.3);
    doc.line(marginLeft, y, marginLeft + contentWidth, y);
    y += 5;
  };

  drawHeader();

  // Order Details Box
  const isWalkIn = String(receipt.fulfillment || '').toUpperCase() === 'WALK_IN_POS';
  const isDelivery = String(receipt.fulfillment || '').toUpperCase() === 'DELIVERY';
  const customerName = (receipt.customer_name || receipt.customer || (isWalkIn ? 'Walk-in customer' : 'Customer')).trim();
  const address = receipt.address || receipt.delivery_address;
  const placedTime = receipt.placed_at || receipt.order_date || receipt.created_at;
  const completedTime = receipt.completed_at;

  doc.setFontSize(9);
  doc.setTextColor(30, 41, 59);

  // Receipt & Order Number
  const orderDisplay = receipt.receipt_number ? `${receipt.receipt_number} (${receipt.order_number})` : receipt.order_number;
  doc.text(`Receipt / Order: ${orderDisplay}`, marginLeft, y);
  y += 4.5;

  doc.text(`Customer: ${customerName}`, marginLeft, y);
  y += 4.5;

  const fulfillmentLabel = isWalkIn ? 'Walk-in POS' : (isDelivery ? 'Station Delivery' : 'Pickup at Station');
  doc.text(`Fulfillment: ${fulfillmentLabel}`, marginLeft, y);
  y += 4.5;

  if (isDelivery && address) {
    const addressLines = doc.splitTextToSize(`Address: ${address}`, contentWidth);
    doc.text(addressLines, marginLeft, y);
    y += addressLines.length * 4;
  }

  // Payment Method & Status
  const paymentMethod = receipt.payment_method || (isWalkIn ? 'Cash' : 'E-Wallet');
  const paymentStatus = receipt.payment_status || (receipt.order_status === 'COMPLETED' ? 'COMPLETED' : 'PENDING');
  doc.text(`Payment: ${paymentMethod} (${paymentStatus})`, marginLeft, y);
  y += 4.5;

  if (receipt.reference_number) {
    doc.text(`Reference No.: ${receipt.reference_number}`, marginLeft, y);
    y += 4.5;
  }

  // Timestamps
  const placedLabel = isWalkIn ? 'Sold' : 'Placed';
  doc.text(`${placedLabel}: ${formatManilaDateTime(placedTime)}`, marginLeft, y);
  y += 4.5;

  if (completedTime) {
    doc.text(`Completed: ${formatManilaDateTime(completedTime)}`, marginLeft, y);
    y += 4.5;
  }

  y += 1;
  // Table Divider line
  doc.setDrawColor(200, 215, 230);
  doc.line(marginLeft, y, marginLeft + contentWidth, y);
  y += 4.5;

  // Table Column Positions
  // Total width: 120mm
  // Item: marginLeft (14) to 74 (width 60)
  // Qty: 76 to 88 (width 12, right-aligned at 88)
  // Price: 90 to 106 (width 16, right-aligned at 106)
  // Subtotal: 108 to 134 (width 26, right-aligned at 134)
  const drawTableHeader = () => {
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text('ITEM DESCRIPTION', marginLeft, y);
    doc.text('QTY', marginLeft + 74, y, { align: 'right' });
    doc.text('PRICE', marginLeft + 96, y, { align: 'right' });
    doc.text('SUBTOTAL', marginLeft + contentWidth, y, { align: 'right' });
    y += 2;
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.2);
    doc.line(marginLeft, y, marginLeft + contentWidth, y);
    y += 4;
  };

  drawTableHeader();

  // Items
  doc.setFontSize(8.5);
  doc.setTextColor(30, 41, 59);

  for (const item of receipt.items) {
    const qty = item.qty !== undefined ? item.qty : (item.quantity !== undefined ? item.quantity : 1);
    const unitPriceStr = `₱${formatAmount(item.unit_price)}`;
    const subtotalStr = `₱${formatAmount(item.subtotal)}`;

    // Wrap product name if long
    const nameLines = doc.splitTextToSize(item.product_name, 58);
    const neededHeight = Math.max(nameLines.length * 4, 5);

    if (y + neededHeight > pageHeight - marginBottom - 25) {
      doc.addPage();
      y = 14;
      drawTableHeader();
      doc.setFontSize(8.5);
      doc.setTextColor(30, 41, 59);
    }

    doc.text(nameLines, marginLeft, y);
    doc.text(String(qty), marginLeft + 74, y, { align: 'right' });
    doc.text(unitPriceStr, marginLeft + 96, y, { align: 'right' });
    doc.text(subtotalStr, marginLeft + contentWidth, y, { align: 'right' });

    y += neededHeight + 1.5;
  }

  // Summary section
  y += 1;
  doc.setDrawColor(200, 215, 230);
  doc.setLineWidth(0.3);
  doc.line(marginLeft, y, marginLeft + contentWidth, y);
  y += 5;

  const subtotalVal = receipt.subtotal !== undefined ? receipt.subtotal : receipt.total;
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text('Subtotal:', marginLeft + 70, y);
  doc.text(`₱${formatAmount(subtotalVal)}`, marginLeft + contentWidth, y, { align: 'right' });
  y += 4;

  if (receipt.discount && parseFloat(String(receipt.discount)) > 0) {
    doc.text('Discount:', marginLeft + 70, y);
    doc.text(`-₱${formatAmount(receipt.discount)}`, marginLeft + contentWidth, y, { align: 'right' });
    y += 4;
  }

  // Total line (bold / larger)
  y += 1;
  doc.setFontSize(10.5);
  doc.setTextColor(11, 61, 145);
  doc.text('Total Amount:', marginLeft + 70, y);
  doc.text(`₱${formatAmount(receipt.total)}`, marginLeft + contentWidth, y, { align: 'right' });
  y += 5;

  if (receipt.cash_tendered !== undefined && receipt.cash_tendered !== null) {
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text('Cash Tendered:', marginLeft + 70, y);
    doc.text(`₱${formatAmount(receipt.cash_tendered)}`, marginLeft + contentWidth, y, { align: 'right' });
    y += 4;

    doc.setTextColor(16, 120, 75);
    doc.text('Change Due:', marginLeft + 70, y);
    doc.text(`₱${formatAmount(receipt.change_due || 0)}`, marginLeft + contentWidth, y, { align: 'right' });
    y += 5;
  }

  // Footer on all pages
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    const footerY = pageHeight - 10;
    doc.setFontSize(7.5);
    doc.setTextColor(140, 150, 165);
    doc.text('AquaLicious Academic Project · Angeles City, Pampanga', pageWidth / 2, footerY - 3, { align: 'center' });
    doc.text(`Page ${i} of ${totalPages} · Official Transaction Summary`, pageWidth / 2, footerY, { align: 'center' });
  }

  return doc.output('blob');
}

/**
 * Generates and triggers browser download of the PDF receipt.
 */
export async function downloadReceiptPdf(receipt: ReceiptPdfData): Promise<void> {
  const blob = await generateReceiptPdf(receipt);
  const cleanOrderNum = String(receipt.order_number || 'receipt').replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `AquaLicious-Receipt-${cleanOrderNum}.pdf`;

  if (typeof window !== 'undefined') {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }, 200);
  }
}
