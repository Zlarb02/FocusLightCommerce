import { Router, Request, Response } from "express";
import Stripe from "stripe";
import { storage } from "../storage/index.js";
import { checkoutSchema } from "../../shared/schema.js";
import { handleError } from "../middleware/middlewares.js";
import { notificationService } from "../services/notificationService.js";
import { buildConfirmationData } from "../services/orderConfirmation.js";
import path from "path";
import fs from "fs";

const router = Router();

// Configuration Stripe
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-02-24.acacia",
});

router.post("/", async (req: Request, res: Response): Promise<void> => {
  try {
    console.log(
      "🔄 Début traitement commande:",
      JSON.stringify(req.body, null, 2)
    );

    const data = checkoutSchema.parse(req.body);
    console.log("✅ Validation schema réussie");

    let customer = await storage.getCustomerByEmail(data.customer.email);
    if (!customer) {
      console.log("🆕 Création nouveau client");
      customer = await storage.createCustomer(data.customer);
    } else {
      console.log("🔄 Mise à jour client existant");
      customer =
        (await storage.updateCustomer(customer.id, data.customer)) || customer;
    }
    console.log("✅ Client traité:", customer.id);

    // Préparer les données de point relais si disponible
    const relayPointData = data.customer.relayPoint
      ? JSON.stringify(data.customer.relayPoint)
      : null;
    console.log("📦 Point relais reçu:", data.customer.relayPoint);
    console.log("📦 Point relais stringifié:", relayPointData);

    console.log("🔄 Création commande...");
    const order = await storage.createOrder({
      customerId: customer.id,
      customerFirstName: customer.firstName,
      customerLastName: customer.lastName,
      customerEmail: customer.email,
      customerPhone: customer.phone || "",
      relayPoint: relayPointData,
      totalAmount: data.totalAmount,
      status: "pending",
    });
    console.log("✅ Commande créée:", order.id, order.orderNumber);

    // Créer les articles de commande et récupérer les détails produits pour l'email
    console.log("🔄 Traitement des articles:", data.items.length);
    // Le panier envoie l'id de la VARIATION dans `productId` (cf. checkoutSchema).
    // On retrouve donc la variation par son id, puis son produit parent.
    const allProducts = await storage.getAllProducts();
    for (const [index, item] of data.items.entries()) {
      console.log(`🔄 Traitement article ${index + 1}:`, item);

      let product = allProducts.find((p) =>
        p.variations?.some((v) => v.id === item.productId)
      );
      let variation = product?.variations?.find((v) => v.id === item.productId);

      // Repli : ancien format où productId était l'id du produit
      if (!variation) {
        product = allProducts.find((p) => p.id === item.productId);
        variation = product?.variations?.find(
          (v) =>
            v.variationType === item.variationType &&
            v.variationValue === item.variationValue
        );
      }
      console.log(
        `📦 Produit: ${product?.name ?? "introuvable"} · variation: ${
          variation ? variation.id : "introuvable"
        }`
      );

      const productName = product?.name || "Produit";

      // Créer l'article en base (convention historique : prix ÷ 100,
      // compensée à l'affichage dans la gestion et les mails)
      await storage.createOrderItem({
        orderId: order.id,
        productId: product?.id ?? item.productId,
        productName: productName,
        variationType: item.variationType || null,
        variationValue: item.variationValue || null,
        quantity: item.quantity,
        unitPrice: item.price / 100,
        totalPrice: (item.price * item.quantity) / 100,
      });

      // Mise à jour du stock de la variation (par son id)
      if (variation) {
        console.log(`📉 Stock variation ${variation.id} : -${item.quantity}`);
        await storage.updateVariationStock(variation.id, -item.quantity);
      }
    }
    console.log("✅ Tous les articles traités");

    // Envoi des notifications email avec facture.
    // Un échec d'envoi ne bloque pas la commande (le paiement est déjà passé),
    // mais il est enregistré : la gestion affiche « confirmation non envoyée ».
    try {
      const result = await notificationService.sendOrderConfirmation(
        await buildConfirmationData(order.id)
      );
      if (result.customerEmailSent) {
        await storage.markConfirmationEmailSent(order.id);
      }
    } catch (emailError) {
      console.error("❌ Erreur envoi des emails de commande:", emailError);
    }

    console.log("✅ Commande finalisée avec succès:", {
      orderId: order.id,
      orderNumber: order.orderNumber || `ALTO-${order.id}`,
      totalAmount: order.totalAmount,
    });

    res.status(201).json({
      orderId: order.id,
      orderNumber: order.orderNumber || `ALTO-${order.id}`,
      customer,
      totalAmount: order.totalAmount,
      status: order.status,
      createdAt: order.createdAt,
    });
  } catch (error) {
    console.error("❌ Erreur dans POST /api/checkout:", error);
    console.error(
      "Stack trace:",
      error instanceof Error ? error.stack : "Pas de stack"
    );
    handleError(res, error);
  }
});

/**
 * Endpoint pour créer un Payment Intent Stripe
 * POST /api/checkout/create-payment-intent
 */
router.post(
  "/create-payment-intent",
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { amount, currency = "eur", metadata = {} } = req.body;

      if (!amount || amount <= 0) {
        res.status(400).json({ error: "Montant invalide" });
        return;
      }

      // Créer le Payment Intent
      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(amount * 100), // Stripe utilise les centimes
        currency,
        metadata,
        // Pas de moyen de paiement à redirection (PayPal, Klarna…) : le site
        // crée la commande après confirmation sans quitter la page, une
        // redirection ferait payer le client sans créer sa commande.
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: "never",
        },
      });

      res.json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
      });
    } catch (error) {
      console.error("Erreur création Payment Intent:", error);
      res.status(500).json({
        error: "Erreur lors de la création du Payment Intent",
        details: error instanceof Error ? error.message : "Erreur inconnue",
      });
    }
  }
);

// Route pour récupérer les détails d'une commande et sa facture
router.get(
  "/order/:orderNumber",
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orderNumber } = req.params;
      console.log("🔍 Recherche commande:", orderNumber);

      // Rechercher la commande par numéro
      const order = await storage.getOrderByNumber(orderNumber);
      if (!order) {
        console.log("❌ Commande non trouvée:", orderNumber);
        res.status(404).json({ error: "Commande non trouvée" });
        return;
      }
      console.log("✅ Commande trouvée:", order.id);

      // Récupérer le client
      const customer = await storage.getCustomerById(order.customerId);
      if (!customer) {
        console.log("❌ Client non trouvé:", order.customerId);
        res.status(404).json({ error: "Client non trouvé" });
        return;
      }
      console.log("✅ Client trouvé:", customer.id);

      // Récupérer les articles de la commande avec les infos de produits
      const orderItems = await storage.getOrderItemsByOrderId(order.id);
      console.log("📦 Articles trouvés:", orderItems.length);

      // Enrichir les articles avec les informations complètes des produits et leurs images
      const enrichedItems = await Promise.all(
        orderItems.map(async (item) => {
          try {
            const product = await storage.getProductById(item.productId);
            let productImage = null;

            if (product) {
              // Trouver la variation correspondante par type et valeur
              if (
                item.variationType &&
                item.variationValue &&
                product.variations
              ) {
                const variation = product.variations.find(
                  (v) =>
                    v.variationType === item.variationType &&
                    v.variationValue === item.variationValue
                );
                if (
                  variation &&
                  variation.images &&
                  variation.images.length > 0
                ) {
                  // Prendre la première image de la variation
                  productImage = variation.images[0].url;
                }
              }
            }

            return {
              ...item,
              productImage,
              productName: product?.name || item.productName,
            };
          } catch (error) {
            console.error(
              `Erreur lors de l'enrichissement de l'article ${item.id}:`,
              error
            );
            return item;
          }
        })
      );

      // Chercher le fichier de facture
      const invoicesDir = path.join(process.cwd(), "invoices");
      let invoiceHTML = null;
      let invoiceNumber = null;

      if (fs.existsSync(invoicesDir)) {
        const invoiceFiles = fs
          .readdirSync(invoicesDir)
          .filter(
            (file) =>
              file.includes(orderNumber) || file.includes(order.id.toString())
          );

        if (invoiceFiles.length > 0) {
          const invoiceFile = invoiceFiles[0];
          invoiceNumber = invoiceFile.replace(".html", "");
          const invoicePath = path.join(invoicesDir, invoiceFile);
          invoiceHTML = fs.readFileSync(invoicePath, "utf8");
        }
      }

      const orderData = {
        id: order.id,
        orderNumber: order.orderNumber || `ALTO-${order.id}`,
        status: order.status,
        totalAmount: order.totalAmount,
        createdAt: order.createdAt,
        customer: {
          firstName: customer.firstName,
          lastName: customer.lastName,
          email: customer.email,
          phone: customer.phone,
        },
        items: enrichedItems,
        invoice: {
          number: invoiceNumber,
          html: invoiceHTML,
        },
        // Ajouter les informations de point relais s'il y en a
        ...(order.relayPoint && {
          relayPoint: order.relayPoint, // Plus besoin de parser car c'est déjà fait dans mapRowToOrder
        }),
      };

      console.log(
        "📦 Point relais dans la commande récupérée:",
        order.relayPoint
      );
      console.log("📦 Point relais après parsing:", order.relayPoint);

      res.json(orderData);
    } catch (error) {
      console.error("Erreur lors de la récupération de la commande:", error);
      res.status(500).json({ error: "Erreur serveur" });
    }
  }
);

export default router;
