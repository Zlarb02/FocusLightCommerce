import { storage } from "../storage/index.js";

/**
 * Reconstruit les données du mail de confirmation depuis la base, pour
 * l'envoi au moment de la commande comme pour un renvoi depuis la gestion.
 * Conventions de stockage : orders.total_amount en euros, order_items.*_price
 * en euros ÷ 100 (les gabarits de mail remultiplient par 100).
 */
export async function buildConfirmationData(orderId: number) {
  const order = await storage.getOrderById(orderId);
  if (!order) throw new Error(`Commande ${orderId} introuvable`);
  const items = await storage.getOrderItemsByOrderId(orderId);

  return {
    orderId: order.id,
    customerEmail: order.customerEmail,
    customerPhone: order.customerPhone || "",
    customerName: `${order.customerFirstName} ${order.customerLastName}`.trim(),
    orderNumber: order.orderNumber || `ALTO-${order.id}`,
    items: items.map((item) => ({
      productName: item.productName,
      variationValue: item.variationValue || "",
      quantity: item.quantity,
      price: Number(item.unitPrice),
    })),
    totalAmount: order.totalAmount / 100,
    relayPoint: order.relayPoint
      ? {
          name: order.relayPoint.name || "",
          address: order.relayPoint.address || "",
          city: order.relayPoint.city || "",
          postalCode: order.relayPoint.postalCode || "",
        }
      : null,
  };
}
