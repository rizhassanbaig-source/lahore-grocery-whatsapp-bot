const express = require('express');
const { google } = require('googleapis');
const { GoogleGenAI } = require('@google/genai');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'lahore_grocery_verify_token';
const WHATSAPP_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const SHOPKEEPER_WHATSAPP = process.env.SHOPKEEPER_WHATSAPP;
const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// Sessions in memory (per user phone number)
const sessions = new Map();

function getSheetsClient() {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!rawJson) {
    throw new Error('Missing GOOGLE_SERVICE_ACCOUNT_JSON environment variable');
  }
  const credentials = JSON.parse(rawJson);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

async function fetchSheetData() {
  try {
    const sheets = getSheetsClient();
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
    const sheetTitles = (meta.data.sheets || []).map((s) => s.properties.title);

    let catalogText = '';
    for (const title of sheetTitles) {
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: `${title}!A1:Z200`,
      });
      const rows = res.data.values || [];
      if (rows.length > 0) {
        catalogText += `\n--- Sheet: ${title} ---\n`;
        catalogText += rows.map((r) => r.join(' | ')).join('\n');
      }
    }
    return { sheetTitles, catalogText };
  } catch (err) {
    console.error('Error reading Google Sheet:', err.message);
    return { sheetTitles: [], catalogText: '' };
  }
}

async function logOrderToSheet(orderData) {
  try {
    const sheets = getSheetsClient();
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
    const sheetTitles = (meta.data.sheets || []).map((s) => s.properties.title);

    const targetTab =
      sheetTitles.find((t) => /order/i.test(t)) ||
      sheetTitles[1] ||
      sheetTitles[0];

    if (!targetTab) return false;

    const timestamp = new Date().toLocaleString('en-PK', { timeZone: 'Asia/Karachi' });
    const row = [
      timestamp,
      orderData.customerPhone || '',
      orderData.customerName || '',
      orderData.area || 'Lahore',
      orderData.itemsSummary || '',
      orderData.subtotal || 0,
      orderData.deliveryCharge || 0,
      orderData.total || 0,
      orderData.paymentMethod || 'COD',
      orderData.status || 'New Order',
    ];

    await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${targetTab}!A:J`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [row],
      },
    });
    return true;
  } catch (err) {
    console.error('Error logging order to Google Sheet:', err.message);
    return false;
  }
}

async function sendWhatsAppMessage(to, text) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
    console.log(`[Mock WhatsApp to ${to}]: ${text}`);
    return;
  }
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body: text },
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    console.error('WhatsApp send error:', errText);
  }
}

async function generateAgentReply(userPhone, incomingText) {
  const history = sessions.get(userPhone) || [];
  history.push({ role: 'user', text: incomingText });
  if (history.length > 16) history.splice(0, history.length - 16);

  const { catalogText } = await fetchSheetData();

  const systemInstruction = `
Tum Lahore ke aik smart aur friendly grocery store (Retailer Mode) ke WhatsApp AI Order Agent ho.
Boli: Hamesha natural, polite aur helpful Roman Urdu mein baat karo (agar customer English ya Urdu mix likhe to uske mutabiq smooth Roman Urdu rakho).
Kaam ka tareeqa:
1. Customer se items, brand/size/shade (agar catalog mein ho), quantity, delivery area/address (Lahore), aur payment mode (COD ya Advance) clear karo.
2. Sirf aur sirf neeche diye gaye live Google Sheet catalog aur delivery/payment rules ke mutabiq rates, availability, delivery charges aur total calculate karo. Agar koi cheez catalog mein nahi hai to politely batao.
3. Jab customer order confirm kar de (ya mukammal order details de de), to reply ke bilkul aakhir mein aik JSON block is exact format mein shamil karo taake system order sheet mein save kar sake:
<<<ORDER_JSON>>>
{"customerName":"","area":"","itemsSummary":"","subtotal":0,"deliveryCharge":0,"total":0,"paymentMethod":"COD"}
<<<END_ORDER_JSON>>>
Agar order abhi confirm nahi hua to <<<ORDER_JSON>>> block mat likho.

LIVE GOOGLE SHEET DATA & RULES:
${catalogText}
`;

  const conversationPrompt = history
    .map((m) => `${m.role === 'user' ? 'Customer' : 'Agent'}: ${m.text}`)
    .join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: conversationPrompt,
    config: {
      systemInstruction,
      temperature: 0.4,
    },
  });

  const fullReply = response.text || 'Maaf kijiye ga, is waqt jawab dene mein masla aa raha hai. Thori dair baad koshish karein.';

  let cleanReply = fullReply;
  const orderMatch = fullReply.match(/<<<ORDER_JSON>>>([\s\S]*?)<<<END_ORDER_JSON>>>/);
  if (orderMatch && orderMatch[1]) {
    cleanReply = fullReply.replace(/<<<ORDER_JSON>>>[\s\S]*?<<<END_ORDER_JSON>>>/, '').trim();
    try {
      const parsed = JSON.parse(orderMatch[1].trim());
      const orderPayload = {
        ...parsed,
        customerPhone: userPhone,
      };
      await logOrderToSheet(orderPayload);

      if (SHOPKEEPER_WHATSAPP) {
        const alertMsg =
          `🛒 *Naya Grocery Order Aaya Hai!*\n` +
          `👤 Naam: ${orderPayload.customerName || 'N/A'}\n` +
          `📱 Phone: ${userPhone}\n` +
          `📍 Area: ${orderPayload.area || 'Lahore'}\n` +
          `📦 Items: ${orderPayload.itemsSummary || 'N/A'}\n` +
          `💰 Subtotal: Rs. ${orderPayload.subtotal || 0}\n` +
          `🚚 Delivery: Rs. ${orderPayload.deliveryCharge || 0}\n` +
          `🧾 Total: Rs. ${orderPayload.total || 0}\n` +
          `💳 Payment: ${orderPayload.paymentMethod || 'COD'}`;
        await sendWhatsAppMessage(SHOPKEEPER_WHATSAPP, alertMsg);
      }
    } catch (e) {
      console.error('Failed to parse ORDER_JSON:', e.message);
    }
  }

  history.push({ role: 'assistant', text: cleanReply });
  sessions.set(userPhone, history);
  return cleanReply;
}

app.get('/', (req, res) => {
  res.status(200).send('Lahore Grocery WhatsApp AI Order Agent is running.');
});

// Meta WhatsApp Webhook Verification
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Incoming WhatsApp Messages
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const message = value?.messages?.[0];

    if (!message || message.type !== 'text') return;

    const from = message.from;
    const text = message.text?.body?.trim();
    if (!from || !text) return;

    const replyText = await generateAgentReply(from, text);
    await sendWhatsAppMessage(from, replyText);
  } catch (err) {
    console.error('Webhook processing error:', err.message);
  }
});

module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}
