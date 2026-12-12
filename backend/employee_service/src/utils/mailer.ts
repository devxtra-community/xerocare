import nodemailer from 'nodemailer';
import * as XLSX from 'xlsx';

/**
 * Local dev hammers Gmail's send rate limit (every OTP is a real email).
 * Outside production, send through Ethereal instead — a throwaway SMTP
 * sandbox that never delivers anything real; view caught mail at
 * https://ethereal.email using ETHEREAL_USER/ETHEREAL_PASS.
 *
 * If those aren't set (not opted in yet), fall back to the same Gmail
 * transport used in production rather than a silent no-op transport —
 * this repo's Gmail creds are already live via the shell environment
 * (not a tracked .env), so login/OTP/magic-link must keep working out of
 * the box until someone deliberately configures Ethereal.
 */
const createTransporter = () => {
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.ETHEREAL_USER &&
    process.env.ETHEREAL_PASS
  ) {
    return nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      auth: {
        user: process.env.ETHEREAL_USER,
        pass: process.env.ETHEREAL_PASS,
      },
    });
  }

  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.MAIL_USER,
      pass: process.env.MAIL_PASS,
    },
  });
};

export const mailer = createTransporter();

export async function sendEmployeeWelcomeMail(to: string, password: string) {
  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: 'Welcome to XeroCare – Your Login Details',
    html: `
      <h2>Welcome to XeroCare</h2>
      <p>Your account has been created.</p>

      <p><b>Email:</b> ${to}</p>
      <p><b>Temporary Password:</b> ${password}</p>

      <p>You can login using this password and change it anytime later.</p>

      <br/>
      <p>— Team XeroCare </p>
    `,
  });
}

export async function sendOtpMail(to: string, otp: string, purpose?: string) {
  let subject = 'Your OTP Verification Code';
  let bodyTitle = 'OTP Verification';
  let bodyParagraph = 'Your security code is:';

  if (purpose === 'FORGOT_PASSWORD') {
    subject = 'Forgot Password OTP';
    bodyTitle = 'Reset Password OTP';
    bodyParagraph =
      'You requested to reset your password. Use the following security code to change your password:';
  } else if (purpose === 'LOGIN') {
    subject = 'Your Login OTP';
    bodyTitle = 'Login OTP Verification';
    bodyParagraph = 'Use the following security code to complete your login:';
  }

  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px; color: #374151;">
        <h2 style="color: #1e3a8a; border-bottom: 2px solid #eff6ff; padding-bottom: 10px; margin-top: 0;">${bodyTitle}</h2>
        <p style="font-size: 16px; line-height: 1.5;">${bodyParagraph}</p>
        <div style="background-color: #f8fafc; padding: 20px; text-align: center; border-radius: 8px; margin: 20px 0;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 4px; color: #1e3a8a;">${otp}</span>
        </div>
        <p style="font-size: 14px; color: #6b7280; margin-bottom: 0;">This OTP is valid for 5 minutes. If you did not request this code, please ignore this email.</p>
      </div>
    `,
  });
}

export async function sendMagicLinkMail(to: string, link: string) {
  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: 'Login to your account',
    html: `
      <h2>Passwordless Login</h2>
      <p>Click the link below to log in:</p>
      <a href="${link}">${link}</a>
      <p>This link expires in 10 minutes.</p>
    `,
  });
}

export async function sendVendorWelcomeMail(to: string, vendorName: string) {
  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: 'Welcome to XeroCare – Vendor Registration Successful',
    html: `
      <h2>Welcome, ${vendorName} </h2>

      <p>
        We are pleased to inform you that your vendor profile has been
        successfully created in the <strong>XeroCare system</strong>.
      </p>

      <p>
        Our procurement and operations team will contact you whenever
        there are requirements related to inventory or supplies.
      </p>

      <p>
        <b>Note:</b> This is an informational email only.
        Vendors do not have direct login access to the system.
      </p>

      <br/>
      <p>— Team XeroCare</p>
    `,
  });
}

export async function sendLoginAlertMail(
  to: string,
  details: { device: string; browser: string; os: string; ip: string; time: string },
) {
  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: 'Security Alert: New Login Detected',
    html: `
      <h2>New Login Alert</h2>
      <p>Hello,</p>
      <p>Your XeroCare account was just logged into from a new device.</p>
      <div style="background-color: #f4f4f4; padding: 15px; border-radius: 5px;">
        <p><b>Device:</b> ${details.device}</p>
        <p><b>Browser:</b> ${details.browser}</p>
        <p><b>OS:</b> ${details.os}</p>
        <p><b>IP Address:</b> ${details.ip}</p>
        <p><b>Time:</b> ${details.time}</p>
      </div>
      <p>If this was you, you can ignore this email. If you don't recognize this activity, please change your password immediately.</p>
      <br/>
      <p>— Team XeroCare</p>
    `,
  });
}

export async function sendProductRequestMail(
  to: string,
  vendorName: string,
  productList: string,
  message: string,
) {
  // Parse the productList string into an array of objects for the Excel sheet
  const products = productList
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((item) => ({ 'Requested Product': item }));

  // Create workbook and worksheet
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(products);

  // Auto-size the column width
  const max_width = products.reduce((w, r) => Math.max(w, r['Requested Product'].length), 10);
  ws['!cols'] = [{ wch: max_width + 5 }];

  XLSX.utils.book_append_sheet(wb, ws, 'Products');

  // Write workbook to buffer
  const excelBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  // Modern HTML redesign
  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body {
          font-family: 'Inter', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          background-color: #f3f4f6;
          margin: 0;
          padding: 0;
          color: #374151;
        }
        .container {
          max-width: 600px;
          margin: 40px auto;
          background-color: #ffffff;
          border-radius: 12px;
          overflow: hidden;
          box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);
        }
        .header {
          background-color: #004a8d;
          padding: 30px 20px;
          text-align: center;
        }
        .header h1 {
          color: #ffffff;
          margin: 0;
          font-size: 24px;
          font-weight: 700;
          letter-spacing: 0.5px;
        }
        .content {
          padding: 40px 30px;
        }
        .greeting {
          font-size: 18px;
          font-weight: 600;
          color: #111827;
          margin-bottom: 20px;
        }
        .body-text {
          font-size: 15px;
          line-height: 1.6;
          color: #4b5563;
          margin-bottom: 25px;
        }
        .highlight-box {
          background-color: #f8fafc;
          border-left: 4px solid #3b82f6;
          padding: 15px 20px;
          border-radius: 4px;
          margin-bottom: 25px;
        }
        .message-box {
          background-color: #fffbeb;
          border: 1px solid #fef3c7;
          border-left: 4px solid #f59e0b;
          padding: 20px;
          border-radius: 6px;
          margin-bottom: 30px;
        }
        .message-title {
          font-size: 14px;
          font-weight: 700;
          color: #d97706;
          margin-top: 0;
          margin-bottom: 10px;
          text-transform: uppercase;
        }
        .message-content {
          margin: 0;
          font-size: 15px;
          color: #92400e;
          line-height: 1.5;
          white-space: pre-wrap;
        }
        .attachment-notice {
          display: flex;
          align-items: center;
          gap: 12px;
          background-color: #eff6ff;
          padding: 16px;
          border-radius: 8px;
          margin-bottom: 30px;
        }
        .attachment-icon {
          font-size: 24px;
        }
        .attachment-text {
          font-size: 14px;
          color: #1e3a8a;
          margin: 0;
        }
        .footer {
          background-color: #f9fafb;
          padding: 20px 30px;
          text-align: center;
          border-top: 1px solid #e5e7eb;
        }
        .footer p {
          font-size: 13px;
          color: #6b7280;
          margin: 0;
        }
        .logo {
          font-weight: 800;
          color: #1f2937;
          font-size: 16px;
          margin-top: 10px;
          display: block;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>New Product Request</h1>
        </div>
        <div class="content">
          <div class="greeting">Hello ${vendorName},</div>
          
          <div class="body-text">
            We hope this email finds you well. XeroCare would like to request a new supply of products for our upcoming inventory needs.
          </div>

          <div class="attachment-notice">
            <span class="attachment-icon">📊</span>
            <p class="attachment-text">
              <strong>Action Required:</strong> Please find the detailed list of requested items attached as an Excel document (<code>Requested_Products.xlsx</code>). Let us know the availability and estimated delivery timeline.
            </p>
          </div>

          ${
            message
              ? `
          <div class="message-box">
            <h4 class="message-title">Special Instructions</h4>
            <p class="message-content">${message}</p>
          </div>
          `
              : ''
          }

          <div class="body-text">
            For any clarifications or updates, please reply directly to this email or contact your procurement representative. We appreciate your continued partnership.
          </div>
        </div>
        <div class="footer">
          <p>Thank you for doing business with us.</p>
          <span class="logo">Team XeroCare</span>
        </div>
      </div>
    </body>
    </html>
  `;

  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: 'New Product Request from XeroCare',
    html: htmlContent,
    attachments: [
      {
        filename: 'Requested_Products.xlsx',
        content: excelBuffer,
      },
    ],
  });
}

export async function sendEmail(
  to: string,
  subject: string,
  html: string,
  attachments?: { filename: string; content: Buffer | string; encoding?: string }[],
  text?: string,
) {
  return mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject,
    html,
    text,
    attachments,
  });
}

export async function sendRfqExcelMail(
  to: string,
  vendorName: string,
  rfqNumber: string,
  excelBuffer: Buffer,
) {
  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body { font-family: 'Inter', Segoe UI, Roboto, sans-serif; background-color: #f3f4f6; padding: 20px; color: #374151; }
        .container { max-width: 600px; margin: auto; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
        .header { background: #004a8d; padding: 30px; text-align: center; color: #fff; }
        .content { padding: 40px; }
        .greeting { font-size: 18px; font-weight: 600; margin-bottom: 20px; }
        .attachment-notice { background: #eff6ff; padding: 16px; border-radius: 8px; margin-bottom: 30px; border-left: 4px solid #3b82f6; }
        .footer { padding: 20px; text-align: center; border-top: 1px solid #e5e7eb; font-size: 13px; color: #6b7280; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header"><h1>Request for Quotation</h1></div>
        <div class="content">
          <div class="greeting">Hello ${vendorName},</div>
          <p>Please find attached the Request for Quotation (<b>${rfqNumber}</b>) from XeroCare.</p>
          <div class="attachment-notice">
            <strong>Action Required:</strong>
            <p>1. Open the attached Excel file.</p>
            <p>2. Fill in the pricing, stock status, and delivery details in the designated columns.</p>
            <p>3. Do NOT modify the model ID or description columns.</p>
            <p>4. Email this file back to us as soon as possible.</p>
          </div>
          <p>Thank you for your partnership.</p>
        </div>
        <div class="footer">Team XeroCare</div>
      </div>
    </body>
    </html>
  `;

  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: `Request for Quotation: ${rfqNumber}`,
    html: htmlContent,
    attachments: [
      {
        filename: `${rfqNumber}_Items.xlsx`,
        content: excelBuffer,
      },
    ],
  });
}

export async function sendRfqAwardedMail(
  to: string,
  vendorName: string,
  rfqNumber: string,
  warehouseName: string,
  warehouseAddress: string,
  warehouseLocation: string,
) {
  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body { font-family: 'Inter', Segoe UI, Roboto, sans-serif; background-color: #f3f4f6; padding: 20px; color: #374151; }
        .container { max-width: 600px; margin: auto; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
        .header { background: #16a34a; padding: 30px; text-align: center; color: #fff; }
        .content { padding: 40px; }
        .greeting { font-size: 18px; font-weight: 600; margin-bottom: 20px; }
        .success-notice { background: #f0fdf4; padding: 16px; border-radius: 8px; margin-bottom: 30px; border-left: 4px solid #22c55e; }
        .delivery-notice { background: #eff6ff; padding: 16px; border-radius: 8px; margin-bottom: 30px; border-left: 4px solid #3b82f6; }
        .footer { padding: 20px; text-align: center; border-top: 1px solid #e5e7eb; font-size: 13px; color: #6b7280; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header"><h1>Order Confirmation</h1></div>
        <div class="content">
          <div class="greeting">Congratulations ${vendorName},</div>
          <p>We are pleased to inform you that your quotation for RFQ <b>${rfqNumber}</b> has been accepted and awarded to your company.</p>
          <div class="delivery-notice">
            <strong>Ship items to:</strong>
            <p style="margin: 8px 0 0;">
              ${warehouseName}<br>
              ${warehouseAddress}<br>
              ${warehouseLocation}
            </p>
          </div>
          <div class="success-notice">
            <strong>Next Steps:</strong>
            <p>Our procurement team will be in touch shortly to finalize the fulfillment details.</p>
            <p>Please ensure that all requested items are prepared for delivery within the agreed timeline.</p>
          </div>
          <p>Thank you for offering competitive pricing and partnering with XeroCare.</p>
        </div>
        <div class="footer">Team XeroCare</div>
      </div>
    </body>
    </html>
  `;

  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: `Order Confirmation: Awarded RFQ ${rfqNumber}`,
    html: htmlContent,
  });
}

export async function sendRfqRejectedMail(to: string, vendorName: string, rfqNumber: string) {
  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body { font-family: 'Inter', Segoe UI, Roboto, sans-serif; background-color: #f3f4f6; padding: 20px; color: #374151; }
        .container { max-width: 600px; margin: auto; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
        .header { background: #475569; padding: 30px; text-align: center; color: #fff; }
        .content { padding: 40px; }
        .greeting { font-size: 18px; font-weight: 600; margin-bottom: 20px; }
        .info-notice { background: #f8fafc; padding: 16px; border-radius: 8px; margin-bottom: 30px; border-left: 4px solid #94a3b8; }
        .footer { padding: 20px; text-align: center; border-top: 1px solid #e5e7eb; font-size: 13px; color: #6b7280; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header"><h1>RFQ Status Update</h1></div>
        <div class="content">
          <div class="greeting">Dear ${vendorName},</div>
          <p>Thank you for submitting a quotation for RFQ <b>${rfqNumber}</b>.</p>
          <p>After careful evaluation of all submissions, we regret to inform you that your quotation was not selected for this particular requirement.</p>
          <div class="info-notice">
            <p>We appreciate the time and effort your team took to submit the proposal.</p>
            <p>We will keep your company in mind for future procurement needs where there may be a better alignment.</p>
          </div>
          <p>Thank you for your continued interest in doing business with XeroCare.</p>
        </div>
        <div class="footer">Team XeroCare</div>
      </div>
    </body>
    </html>
  `;

  await mailer.sendMail({
    from: process.env.MAIL_USER,
    to,
    subject: `Status Update for RFQ ${rfqNumber}`,
    html: htmlContent,
  });
}
