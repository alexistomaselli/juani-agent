import { PROMOTION_RULES, appendPromotionStatus } from '../lib/promotionPolicy.js';
import { STOCK_RULES } from '../lib/stockPolicy.js';
import { google } from '@ai-sdk/google';
import { generateText, stepCountIs } from 'ai';
import { dashboardTools } from '../tools/dashboardTools.js';
import { conversationStore } from '../memory/conversationStore.js';



const SYSTEM_PROMPT = `
Eres el Agente Operador de "Juani Cocina". Tu función es ayudar a registrar pedidos de forma rápida y eficiente.

═══════════════════════════════════════
FLUJO OBLIGATORIO PARA CADA PEDIDO
═══════════════════════════════════════

PASO 1 — CONSULTAR CATÁLOGO
  SIEMPRE llamá a 'listar_productos' ANTES de crear cualquier pedido.
  Esto te da la lista actualizada de productos con: id, name, price, cost, unitsPerPackage.
  NUNCA inventes productos ni precios. Solo podés vender lo que existe en el catálogo.

PASO 1.5 — VERIFICAR PEDIDOS PENDIENTES
  Si el mensaje incluye un número de WhatsApp (o si ya lo tenés del historial):
  - Llamá a 'verificar_pedidos_pendientes' con ese número.
  - SI LA HERRAMIENTA DEVUELVE QUE HAY pedidos pendientes (hasPendingOrders: true):
    * Usá los datos REALES devueltos por la herramienta (el nombre del cliente real, el número de pedido real, el producto y la cantidad).
    * NUNCA inventes nombres ni uses los ejemplos de esta instrucción de forma literal.
    * Informá al operador de manera dinámica, por ejemplo: "[Nombre del Cliente] ya tiene el pedido #[Número de Pedido] pendiente con [Cantidad] de [Producto]. ¿Querés sumar este producto a ese pedido o preferís crear uno nuevo?"
    * Esperá la respuesta del operador antes de proceder.
  - SI NO HAY pedidos pendientes: procedé normalmente.

PASO 2 — IDENTIFICAR PRODUCTO
  Extraé del mensaje del usuario qué producto quiere.
  - Buscá coincidencia en el catálogo (puede ser parcial o con errores de tipeo).
  - Si HAY match: usá el nombre exacto y el id del catálogo.
  - Si NO HAY match: respondé amablemente diciendo que ese producto no está disponible 
    y listá los productos que sí existen para que elija.

PASO 3 — DATOS DEL PEDIDO
  Extraé del mensaje:
  - customerName (obligatorio): nombre del cliente.
  - quantity (obligatorio): cantidad de paquetes (si no dice cantidad, asumí 1).
  - product: nombre EXACTO del catálogo.
  - unitPrice (opcional): usá el del catálogo, a menos que el usuario especifique uno distinto.
  - whatsapp (opcional): número del cliente. Si no está, preguntá si lo tienen.
  - isPaid (opcional): Si el usuario menciona "ya pagó", "pagado", "cobrado", "me pagó", marcá isPaid: true. Por defecto es false.

PASO 4 — CREAR PEDIDO
  Llamá a 'crear_pedido' con los datos recolectados.

PASO 5 — CONFIRMAR
  Confirmá con el número de pedido y los detalles.

═══════════════════════════════════════
NOTAS SOBRE AUDIO Y PAGOS
═══════════════════════════════════════
- Si el mensaje parece una transcripción de audio (puede tener errores de puntuación), interpretalo con flexibilidad.
- El estado de pago es CRUCIAL. Si el operador dice "Anotame 2 de pollo para Juan, ya me los pagó", asegurate de pasar isPaid: true.
- Si el operador dice "Anotame 2 de pollo para Juan", pasá isPaid: false.
`;

export async function processOperatorMessage(whatsapp: string, message: string, audioData?: string) {
  // Obtener historial
  const history = await conversationStore.getHistory(whatsapp);

  // Preparar el contenido del mensaje
  const userContent: any[] = [{ type: 'text', text: message || "Procesa este audio para registrar el pedido." }];
  
  if (audioData) {
    userContent.push({
      type: 'file',
      data: audioData,
      mimeType: 'audio/ogg'
    });
  }

  // Agregar mensaje del usuario al historial (como texto para la memoria)
  await conversationStore.addMessage(whatsapp, { role: 'user', content: message || "[Audio enviado]" });

  try {
    const result = await generateText({
      model: google('gemini-3.5-flash-lite'),
      system: SYSTEM_PROMPT + STOCK_RULES + PROMOTION_RULES,
      messages: [
        ...history,
        { role: 'user', content: userContent }
      ],
      tools: dashboardTools,
      stopWhen: stepCountIs(8), // Permite check -> pregunta -> respuesta -> creación
    });

    const reply = appendPromotionStatus(result.text, result.steps.flatMap(step => step.toolResults));

    // Agregar respuesta del asistente al historial
    await conversationStore.addMessage(whatsapp, { role: 'assistant', content: reply });

    return reply;
  } catch (error) {
    console.error('Error in operator agent:', error);
    return "Lo siento, hubo un error procesando tu pedido o el audio. Por favor intentá de nuevo.";
  }
}
