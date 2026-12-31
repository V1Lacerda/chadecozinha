const {onCall, onRequest, HttpsError} =
  require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const admin = require("firebase-admin");
const {MercadoPagoConfig, Preference} = require("mercadopago");

admin.initializeApp();
const db = admin.firestore();

const MP_TOKEN = defineSecret("MERCADOPAGO_ACCESS_TOKEN");
const EMAILJS_KEY = defineSecret("EMAILJS_PRIVATE_KEY");

const SITE_URL = "https://chadecozinha-eosin.vercel.app";
const WEBHOOK_URL =
  "https://us-central1-chacozinha-68464.cloudfunctions.net/webhookMP";
const ORIGINS = process.env.FUNCTIONS_EMULATOR ?
  [SITE_URL, /^http:\/\/localhost(:\d+)?$/] : [SITE_URL];

const text = (value, max) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

exports.criarPagamento = onCall(
    {secrets: [MP_TOKEN], cors: ORIGINS},
    async (request) => {
      const data = request.data || {};
      const id = text(data.id, 100);
      const guestName = text(data.guestName, 100);
      const guestPhone = text(data.guestPhone, 30);

      if (!id || id.includes("/") || !guestName) {
        throw new HttpsError("invalid-argument", "Informe presente e nome.");
      }

      const snap = await db.collection("products").doc(id).get();
      if (!snap.exists) {
        throw new HttpsError("not-found", "Presente não encontrado.");
      }
      const product = snap.data();
      if (product.available !== true) {
        throw new HttpsError(
            "failed-precondition", "Este presente já foi escolhido.");
      }
      const price = Number(product.price);
      if (!(price > 0)) {
        throw new HttpsError("failed-precondition", "Presente sem preço.");
      }

      const orderRef = db.collection("orders").doc();
      await orderRef.set({
        productId: id,
        productName: product.name,
        price,
        guestName,
        guestPhone,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      try {
        const client = new MercadoPagoConfig({accessToken: MP_TOKEN.value()});
        const result = await new Preference(client).create({body: {
          items: [{
            id,
            title: product.name,
            quantity: 1,
            unit_price: price,
            currency_id: "BRL",
          }],
          external_reference: orderRef.id,
          back_urls: {success: `${SITE_URL}/agradecimento`},
          auto_return: "approved",
          notification_url: `${WEBHOOK_URL}?source_news=webhooks`,
        }});
        return {init_point: result.init_point};
      } catch (error) {
        console.error("Erro MP:", error);
        throw new HttpsError("internal", "Falha ao gerar o pagamento.");
      }
    });

const sendEmail = async (order, duplicate, date) => {
  const prefix = duplicate ? "PAGAMENTO EM DOBRO (estornar): " : "";
  const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({
      service_id: "service_lo8eqtl",
      template_id: "template_viydnkg",
      user_id: "NwdXpXvAy9BI-nu4N",
      accessToken: EMAILJS_KEY.value(),
      template_params: {
        product_name: prefix + order.productName,
        product_price: Number(order.price).toFixed(2).replace(".", ","),
        chosen_by: order.guestName,
        phone: order.guestPhone || "Não informado",
        chosen_at: date,
      },
    }),
  });
  if (!response.ok) {
    throw new Error(`EmailJS ${response.status}: ${await response.text()}`);
  }
};

exports.webhookMP = onRequest(
    {secrets: [MP_TOKEN, EMAILJS_KEY], invoker: "public"},
    async (req, res) => {
      const body = req.body || {};
      const type = req.query.type || req.query.topic || body.type;
      const paymentId = String(
          req.query["data.id"] || (body.data && body.data.id) ||
          req.query.id || "");

      if (type !== "payment" || !/^\d+$/.test(paymentId)) {
        res.sendStatus(200);
        return;
      }

      try {
        const response = await fetch(
            `https://api.mercadopago.com/v1/payments/${paymentId}`,
            {headers: {Authorization: `Bearer ${MP_TOKEN.value()}`}});
        if (!response.ok) {
          console.error("Consulta MP falhou:", response.status, paymentId);
          // 404: id inexistente, não adianta repetir
          res.sendStatus(response.status === 404 ? 200 : 500);
          return;
        }
        const payment = await response.json();
        const orderId = String(payment.external_reference || "");

        if (payment.status !== "approved" || payment.currency_id !== "BRL" ||
            !orderId || orderId.includes("/")) {
          res.sendStatus(200);
          return;
        }

        const date = new Date().toLocaleString(
            "pt-BR", {timeZone: "America/Sao_Paulo"});
        const orderRef = db.collection("orders").doc(orderId);

        const done = await db.runTransaction(async (tx) => {
          const orderSnap = await tx.get(orderRef);
          if (!orderSnap.exists) return null;
          const order = orderSnap.data();
          if (order.status !== "pending") {
            if (order.payment_id !== paymentId) {
              console.warn("Outro pagamento no pedido:", orderId, paymentId);
            }
            return null;
          }
          if (!(Number(payment.transaction_amount) >= Number(order.price))) {
            console.warn("Valor menor que o pedido:", orderId, paymentId);
            return null;
          }
          const productRef = db.collection("products").doc(order.productId);
          const productSnap = await tx.get(productRef);
          if (!productSnap.exists) {
            console.warn("Produto removido; estornar:", orderId, paymentId);
            return null;
          }

          const duplicate = productSnap.data().available !== true;
          const guestName = order.guestName ||
            (payment.payer && payment.payer.first_name) || "Convidado";

          tx.update(orderRef, {
            status: duplicate ? "duplicate" : "approved",
            payment_id: paymentId,
            approved_at: admin.firestore.FieldValue.serverTimestamp(),
          });
          if (!duplicate) {
            tx.update(productRef, {
              available: false,
              chosen_by: guestName,
              chosen_at: date,
              order_id: orderId,
            });
          }
          return {order: {...order, guestName}, duplicate};
        });

        if (done) {
          // Falha no e-mail não desfaz a compra já registrada
          await sendEmail(done.order, done.duplicate, date)
              .catch((error) => console.error("Erro no e-mail:", error));
        }
        res.sendStatus(200);
      } catch (error) {
        console.error("Erro no webhook:", error);
        res.sendStatus(500);
      }
    });
