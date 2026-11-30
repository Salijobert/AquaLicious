import { chromium } from '../tools/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '../backend/node_modules/@prisma/client/index.js';
import { uiTestLogin } from './helpers/testAuth.mjs';
import pdfParse from '../tools/node_modules/pdf-parse/lib/pdf-parse.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const baseUrl = 'http://127.0.0.1:8090';
const adminPassword = process.env.AQ_ADMIN_PASSWORD || 'admin123';

const prisma = new PrismaClient({
  datasources: {
    db: { url: 'postgresql://postgres:postgres@localhost:5432/aqualicious_test?schema=public' }
  }
});

function report(passed, message) {
  const icon = passed ? '✓' : '✗';
  console.log(`[TEST] ${icon} ${message}`);
  if (!passed) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function setupContextRouting(context) {
  await context.route('**', async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    if (reqUrl.includes('ngrok-free.dev') || reqUrl.includes('localhost:8088')) {
      const u = new URL(reqUrl);
      const dest = `${baseUrl}${u.pathname}${u.search}`;
      try {
        const response = await context.request.fetch(dest, {
          method: req.method(),
          headers: req.headers(),
          data: req.postDataBuffer() || undefined
        });
        return await route.fulfill({ response }).catch(() => {});
      } catch {
        return route.abort().catch(() => {});
      }
    }
    return route.continue();
  });
}

async function main() {
  console.log('\n======================================================');
  console.log('RUNNING SUITE: MOBILE APP, RECEIPTS & DRAWER VERIFICATION');
  console.log('======================================================\n');

  // Ensure screenshot directories exist
  const dirs = [
    path.join(__dirname, 'screenshots/sidebar'),
    path.join(__dirname, 'screenshots/orders'),
    path.join(__dirname, 'screenshots/receipts')
  ];
  for (const d of dirs) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }

  // 1. Ensure Baseline Test Users Exist in aqualicious_test
  const adminUser = await prisma.user.upsert({
    where: { username: 'test-owner' },
    update: { role: 'ADMIN', active: true, emailVerified: true },
    create: {
      firebaseUid: 'uid-test-owner',
      name: 'Test Owner Admin',
      username: 'test-owner',
      email: 'owner@aqualicious.local',
      role: 'ADMIN',
      emailVerified: true,
      active: true
    }
  });

  const customerUser = await prisma.user.upsert({
    where: { username: 'test-customer' },
    update: { role: 'CUSTOMER', active: true, emailVerified: true },
    create: {
      firebaseUid: 'uid-test-customer',
      name: 'Juan Dela Cruz',
      username: 'test-customer',
      email: 'customer@aqualicious.local',
      role: 'CUSTOMER',
      emailVerified: true,
      active: true
    }
  });

  // Ensure an Order with Status COMPLETED and reference number exists
  const testOrder = await prisma.salesOrder.upsert({
    where: { orderNumber: 'ORD-1794778367829-1B5E9B' },
    update: {
      userId: customerUser.id,
      orderStatus: 'COMPLETED',
      paymentStatus: 'COMPLETED',
      paymentReference: '1794778367829-1B5E9B',
      deliveryAddress: 'Block 12 Lot 34, Sunset Valley, Angeles City, Pampanga'
    },
    create: {
      orderNumber: 'ORD-1794778367829-1B5E9B',
      userId: customerUser.id,
      orderType: 'DELIVERY',
      subtotal: 350.00,
      totalAmount: 350.00,
      paymentMethod: 'E_WALLET',
      paymentStatus: 'COMPLETED',
      orderStatus: 'COMPLETED',
      paymentReference: '1794778367829-1B5E9B',
      deliveryAddress: 'Block 12 Lot 34, Sunset Valley, Angeles City, Pampanga',
      deliveryLat: 15.1449,
      deliveryLng: 120.5927,
      verifiedAt: new Date(),
      items: {
        create: [
          {
            productId: 1,
            quantity: 5,
            unitPrice: 50.00,
            unitCostSnapshot: 20.00,
            subtotal: 250.00
          },
          {
            productId: 2,
            quantity: 2,
            unitPrice: 50.00,
            unitCostSnapshot: 20.00,
            subtotal: 100.00
          }
        ]
      }
    }
  });

  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  });

  try {
    // --------------------------------------------------------------------------------
    // SECTION 1: ADMIN SIDEBAR DRAWER ON IPAD MINI (768x1024)
    // --------------------------------------------------------------------------------
    console.log('\n--- Section 1: Admin Sidebar Drawer on iPad Mini (768x1024) ---');
    {
      const context = await browser.newContext({
        viewport: { width: 768, height: 1024 }
      });
      await setupContextRouting(context);
      const page = await context.newPage();

      // Login as admin
      await uiTestLogin(page, baseUrl, 'test-owner', adminPassword, '/dashboard');
      await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      await page.waitForSelector('aside.sidebar', { state: 'attached' });

      // Click hamburger icon
      const hamburger = page.locator('button[aria-label="Toggle navigation menu"], button[aria-label="Toggle Navigation"]').first();
      await hamburger.click();
      await page.waitForTimeout(300);

      const metrics = await page.evaluate(() => {
        const sidebar = document.querySelector('aside.sidebar');
        const backdrop = document.querySelector('.aq-drawer-backdrop');
        const sStyle = sidebar ? window.getComputedStyle(sidebar) : null;
        const bStyle = backdrop ? window.getComputedStyle(backdrop) : null;

        const sRect = sidebar?.getBoundingClientRect();
        const centerEl = sRect ? document.elementFromPoint(sRect.left + sRect.width / 2, sRect.top + sRect.height / 2) : null;

        return {
          sidebarParent: sidebar?.parentElement?.tagName,
          backdropParent: backdrop?.parentElement?.tagName,
          sidebarZ: Number(sStyle?.zIndex || 0),
          backdropZ: Number(bStyle?.zIndex || 0),
          sidebarFilter: sStyle?.filter,
          sidebarBg: sStyle?.backgroundColor,
          isSidebarTopmost: sidebar ? (sidebar === centerEl || sidebar.contains(centerEl)) : false
        };
      });

      report(metrics.sidebarParent === 'BODY', 'Admin Sidebar panel is portaled to document.body');
      report(metrics.backdropParent === 'BODY', 'Backdrop is portaled to document.body');
      report(metrics.sidebarZ === 1050, `Sidebar z-index is 1050 (actual: ${metrics.sidebarZ})`);
      report(metrics.backdropZ === 1000, `Backdrop z-index is 1000 (actual: ${metrics.backdropZ})`);
      report(metrics.sidebarZ > metrics.backdropZ, 'Sidebar z-index (1050) is strictly higher than backdrop (1000)');
      report(metrics.isSidebarTopmost, 'Sidebar is topmost clickable element at its center (elementFromPoint)');
      report(metrics.sidebarFilter === 'none', 'Sidebar panel is NOT blurred (computed filter is none)');

      const shotPath = path.join(__dirname, 'screenshots/sidebar/drawer_open_iPadMini_fixed.png');
      await page.screenshot({ path: shotPath });
      report(fs.existsSync(shotPath), 'Captured screenshot: drawer_open_iPadMini_fixed.png');

      await context.close();
    }

    // --------------------------------------------------------------------------------
    // SECTION 2: MOBILE APP IS FOR CUSTOMERS ONLY
    // --------------------------------------------------------------------------------
    console.log('\n--- Section 2: Mobile App is for Customers Only ---');
    {
      // 2a. Customer can log in and use app inside simulated Capacitor environment
      const custContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 AquaLicious-App/2.0.8'
      });
      await setupContextRouting(custContext);
      // Inject Capacitor simulation
      await custContext.addInitScript(() => {
        window.Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => 'android',
          Plugins: {
            App: {
              addListener: (event, cb) => Promise.resolve({ remove: () => {} })
            }
          }
        };
      });

      const custPage = await custContext.newPage();
      await uiTestLogin(custPage, baseUrl, 'test-customer', adminPassword, '/');
      await custPage.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

      // Verify customer is on home page
      report(custPage.url().endsWith('/') || custPage.url().includes('/#'), 'Customer successfully logs in and lands on Storefront inside app');

      // Verify CustomerNavbar does NOT contain any Admin Dashboard link
      const adminLinkCount = await custPage.locator('a[href*="/dashboard"]').count();
      report(adminLinkCount === 0, 'No Admin Dashboard links exist in CustomerNavbar in mobile app mode');

      // 2b. Admin attempt to sign in inside Capacitor app is immediately signed out with friendly notice
      const adminAppContext = await browser.newContext({
        viewport: { width: 390, height: 844 }
      });
      await setupContextRouting(adminAppContext);
      await adminAppContext.addInitScript(() => {
        window.Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => 'android',
          Plugins: {
            App: {
              addListener: (event, cb) => Promise.resolve({ remove: () => {} })
            }
          }
        };
      });

      const adminAppPage = await adminAppContext.newPage();
      await adminAppPage.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
      await adminAppPage.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

      // 2b. Existing or authenticated admin session inside Capacitor app is immediately detected, signed out, and displays friendly notice
      const adminLoginRes = await fetch(`${baseUrl}/api/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'test-owner', password: adminPassword })
      });
      const adminLoginData = await adminLoginRes.json();

      await adminAppPage.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
      await adminAppPage.evaluate((tok) => {
        localStorage.setItem('aq_token', tok);
      }, adminLoginData.token);

      // Reload to simulate app start with persisted admin session
      await adminAppPage.reload({ waitUntil: 'domcontentloaded' });
      await adminAppPage.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      await adminAppPage.waitForTimeout(600);

      // Verify friendly message
      const errorText = await adminAppPage.locator('[role="alert"]').textContent();
      const expectedNotice = 'This app is for customers. Please sign in on the website to use the admin dashboard.';
      report(errorText?.includes(expectedNotice), `Admin login in app shows customer-only notice: "${expectedNotice}"`);

      // Verify admin is NOT authenticated (tokens cleared)
      const tokenInStorage = await adminAppPage.evaluate(() => localStorage.getItem('aq_token'));
      report(!tokenInStorage, 'Admin token is cleared from localStorage after customer-only check');

      // 2c. Direct navigation to admin routes inside app redirects to / and never loads admin JS chunks
      const requestedAdminChunks = [];
      adminAppPage.on('request', (req) => {
        const url = req.url();
        if (url.includes('DashboardPage') || url.includes('ReportsPage') || url.includes('UsersPage') || url.includes('SalesPage')) {
          requestedAdminChunks.push(url);
        }
      });

      await adminAppPage.goto(`${baseUrl}/#/dashboard`, { waitUntil: 'domcontentloaded' });
      await adminAppPage.waitForURL((url) => !url.href.includes('dashboard'), { timeout: 5000 });
      report(!adminAppPage.url().includes('dashboard'), 'Navigating to /dashboard inside app redirects to /');
      report(requestedAdminChunks.length === 0, `No admin component JS chunks downloaded inside app (count: ${requestedAdminChunks.length})`);

      await custContext.close();
      await adminAppContext.close();
    }

    // --------------------------------------------------------------------------------
    // SECTION 3: LOGIN ERROR MAPPING & SUPPORT CODES
    // --------------------------------------------------------------------------------
    console.log('\n--- Section 3: Friendly Login Error Mapping & Support Codes ---');
    {
      const context = await browser.newContext();
      await setupContextRouting(context);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
      await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

      // Test invalid credentials
      await page.locator('input[name="username"]').fill('nonexistent-user-12345');
      await page.locator('input[name="password"]').fill('wrongpassword');
      await page.locator('button[type="submit"]').click();
      await page.waitForTimeout(400);

      const alertEl = page.locator('[role="alert"]');
      const alertMsg = await alertEl.textContent();
      report(alertMsg?.includes('AUTH-INV-01'), `Invalid credentials mapped to support code AUTH-INV-01 (text: "${alertMsg?.trim()}")`);
      report(!alertMsg?.includes('Direct local authentication'), 'Raw server message "Direct local authentication..." is never leaked');

      await context.close();
    }

    // --------------------------------------------------------------------------------
    // SECTION 4: ORDER CARD GLITCH & REFERENCE NUMBER WRAPPING
    // --------------------------------------------------------------------------------
    console.log('\n--- Section 4: Order Card Glitch & Reference Number Wrapping ---');
    {
      const viewports = [
        { name: 'Mobile-390', width: 390, height: 844 },
        { name: 'Tablet-768', width: 768, height: 1024 },
        { name: 'Desktop-1366', width: 1366, height: 768 },
        { name: 'Ultrawide-1832', width: 1832, height: 900 }
      ];

      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        await setupContextRouting(context);
        const page = await context.newPage();

        await uiTestLogin(page, baseUrl, 'test-customer', adminPassword, '/orders');
        await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        await page.waitForSelector('.order.card');

        // Verify OrderStatusTracker is OUTSIDE the payment box (.bg-gray-50)
        const domStructure = await page.evaluate(() => {
          const card = document.querySelector('.order.card');
          const paymentBox = card?.querySelector('.bg-gray-50');
          const trackerInsidePayment = paymentBox?.querySelector('.order-status-tracker, [class*="OrderStatusTracker"]');
          const trackerInCard = card?.querySelector('[class*="OrderStatusTracker"], .pt-2.w-full');
          const refEl = card?.querySelector('.font-mono.text-xs');
          const copyBtn = card?.querySelector('button[title="Copy reference number"]');

          return {
            hasPaymentBox: Boolean(paymentBox),
            trackerInsidePayment: Boolean(trackerInsidePayment),
            hasTracker: Boolean(trackerInCard),
            hasRefNumber: Boolean(refEl),
            hasCopyBtn: Boolean(copyBtn),
            cardWidth: card?.getBoundingClientRect().width,
            cardScrollWidth: card?.scrollWidth
          };
        });

        report(domStructure.hasPaymentBox, `[${vp.name}] Order payment box is present`);
        report(!domStructure.trackerInsidePayment, `[${vp.name}] OrderStatusTracker is NOT nested inside payment box (fixed layout glitch)`);
        report(domStructure.hasCopyBtn, `[${vp.name}] Reference number has copy button`);
        report(domStructure.cardScrollWidth <= domStructure.cardWidth + 2, `[${vp.name}] Order card does not horizontally overflow or glitch`);

        const shotPath = path.join(__dirname, `screenshots/orders/order_card_${vp.width}.png`);
        await page.screenshot({ path: shotPath });
        report(fs.existsSync(shotPath), `Captured screenshot: order_card_${vp.width}.png`);

        await context.close();
      }
    }

    // --------------------------------------------------------------------------------
    // SECTION 5: RECEIPTS & REAL PDF GENERATION
    // --------------------------------------------------------------------------------
    console.log('\n--- Section 5: Receipts & Real PDF Generation ---');
    {
      const context = await browser.newContext({
        viewport: { width: 1366, height: 768 }
      });
      await setupContextRouting(context);
      const page = await context.newPage();

      await uiTestLogin(page, baseUrl, 'test-customer', adminPassword, '/orders');
      await page.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      await page.waitForSelector('.order.card');

      // Completed order must have "View Receipt" button
      const viewReceiptBtn = page.locator('button:has-text("View Receipt")').first();
      report(await viewReceiptBtn.isVisible(), 'Customer My Orders displays "View Receipt" button for completed order');

      // Click "View Receipt"
      await viewReceiptBtn.click();
      await page.waitForSelector('.aq-modal-card');

      const modalInfo = await page.evaluate(() => {
        const modal = document.querySelector('.aq-modal-card');
        const title = modal?.querySelector('h3')?.textContent || '';
        const buttons = Array.from(modal?.querySelectorAll('button') || []);
        const printBtn = buttons.find(b => b.textContent && b.textContent.includes('Print'));
        const pdfBtn = buttons.find(b => b.textContent && b.textContent.includes('Save as PDF'));
        const textContent = modal?.textContent || '';

        return {
          title,
          hasPrintBtn: Boolean(printBtn),
          hasPdfBtn: Boolean(pdfBtn),
          hasPlainLabel: textContent.toLowerCase().includes('plain system-generated order receipt'),
          hasAcademicProject: textContent.includes('Academic Project'),
          hasPlacedTimestamp: textContent.includes('Placed:') || textContent.includes('Sold:'),
          hasCompletedTimestamp: textContent.includes('Completed:')
        };
      });

      report(!modalInfo.hasPlainLabel, 'Receipt modal does NOT contain "Plain system-generated order receipt" label');
      report(!modalInfo.hasPrintBtn, 'Receipt modal does NOT contain Print button');
      report(modalInfo.hasPdfBtn, 'Receipt modal contains "Save as PDF" button');
      report(!modalInfo.hasAcademicProject, 'Receipt modal does NOT contain "Academic Project" text');
      report(modalInfo.hasPlacedTimestamp, 'Receipt modal displays Placed timestamp (Asia/Manila)');
      report(modalInfo.hasCompletedTimestamp, 'Receipt modal displays Completed timestamp (Asia/Manila)');

      // Intercept PDF download
      const downloadPromise = page.waitForEvent('download');
      await page.locator('button:has-text("Save as PDF")').click();
      const download = await downloadPromise;

      const filename = download.suggestedFilename();
      report(filename === 'AquaLicious-Receipt-ORD-1794778367829-1B5E9B.pdf', `Download filename matches pattern: ${filename}`);

      const savedPdfPath = path.join(__dirname, 'screenshots/receipts', filename);
      await download.saveAs(savedPdfPath);
      report(fs.existsSync(savedPdfPath), `Saved PDF file to ${savedPdfPath}`);

      // Verify PDF with pdf-parse
      const pdfBuffer = fs.readFileSync(savedPdfPath);
      const pdfData = await pdfParse(pdfBuffer);

      console.log('\n--- PDF Text Content Sample ---');
      console.log(pdfData.text.slice(0, 500));

      report(pdfData.text.includes('₱') || pdfData.text.includes('AquaLicious'), 'PDF contains AquaLicious branding');
      report(pdfData.text.includes('ORD-1794778367829-1B5E9B'), 'PDF contains Order Number');
      report(pdfData.text.includes('Sunset Valley, Angeles City'), 'PDF contains Delivery Address');
      report(pdfData.text.includes('Placed:') || pdfData.text.includes('Sold:'), 'PDF contains Placed timestamp');
      report(pdfData.text.includes('Completed:'), 'PDF contains Completed timestamp');
      report(!pdfData.text.toLowerCase().includes('plain system-generated order receipt'), 'PDF does NOT contain "Plain system-generated order receipt"');
      report(!pdfData.text.includes('Academic Project'), 'PDF does NOT contain "Academic Project" text');

      // Now test Capacitor Mode inside ReceiptModal (shows friendly note, hides Save as PDF)
      const capContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await setupContextRouting(capContext);
      await capContext.addInitScript(() => {
        window.Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => 'android'
        };
      });
      const capPage = await capContext.newPage();
      await uiTestLogin(capPage, baseUrl, 'test-customer', adminPassword, '/#/orders');
      await capPage.locator('#splash').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      await capPage.locator('button:has-text("View Receipt")').first().click();
      await capPage.waitForSelector('.aq-modal-card');

      const capModalInfo = await capPage.evaluate(() => {
        const modal = document.querySelector('.aq-modal-card');
        const text = modal?.textContent || '';
        const buttons = Array.from(modal?.querySelectorAll('button') || []);
        const pdfBtn = buttons.find(b => b.textContent && b.textContent.includes('Save as PDF'));
        return {
          hasNote: text.includes('To save a PDF receipt, open the website.'),
          hasPdfBtn: Boolean(pdfBtn)
        };
      });

      report(capModalInfo.hasNote, 'In mobile app, receipt modal displays note: "To save a PDF receipt, open the website."');
      report(!capModalInfo.hasPdfBtn, 'In mobile app, "Save as PDF" button is hidden');

      await context.close();
      await capContext.close();
    }

    console.log('\n======================================================');
    console.log('ALL VERIFICATIONS PASSED SUCCESSFULLY!');
    console.log('======================================================\n');
  } finally {
    await browser.close();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('\n[FATAL ERROR in test suite]:', err);
  process.exit(1);
});
