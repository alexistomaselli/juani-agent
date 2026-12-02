import { tool } from 'ai';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { readOrderPromotion } from '../lib/promotionPolicy.js';
import { randomUUID } from 'crypto';

export const dashboardTools = {
  consultar_promocion: tool({
    description: 'Consulta el estado actual de la promoción de un cliente. Usá el UUID real obtenido de buscar_ultimo_pedido y el WhatsApp del cliente. No calcules porciones desde el historial del chat.',
    inputSchema: z.object({ orderId: z.string().uuid(), whatsapp: z.string().min(1) }),
    execute: async ({ orderId, whatsapp }) => ({ promotions: await readOrderPromotion(orderId, whatsapp), promotionAction: 'consulted' }),
  }),
  listar_productos: tool({
    description: 'Obtiene TODOS los productos activos del catálogo, incluidos los que tienen stock cero. Stock indica si se puede tomar pedido; no excluyas los agotados al mostrar el catálogo. "description" contiene información pública del producto para ofrecer al cliente. "agentInstructions" contiene instrucciones internas exclusivas para ti sobre cómo interpretar cantidades y vender el producto. NUNCA menciones las "agentInstructions" en tu respuesta al cliente, úsalas solo para guiar tu lógica interna.',
    inputSchema: z.object({}),
    execute: async () => {
      try {
        const { data, error } = await supabase
          .from('Product')
          .select('id, name, price, cost, unitsPerPackage, active, stock, description, agentInstructions')
          .eq('active', true)
          .order('name');

        if (error) throw error;
        return { products: data };
      } catch (error: any) {
        console.error('Error fetching products:', error.message);
        return { error: 'No se pudo obtener el catálogo de productos.' };
      }
    },
  }),

  crear_pedido: tool({
    description: 'Registra un nuevo pedido en el sistema para un cliente.',
    inputSchema: z.object({
      customerName: z.string().describe('Nombre completo del cliente'),
      whatsapp: z.string().optional().describe('Número de WhatsApp del cliente (sin prefijo)'),
      product: z.string().describe('Nombre exacto del producto del catálogo'),
      productId: z.string().describe('ID del producto del catálogo'),
      quantity: z.number().int().positive().describe('Cantidad de paquetes pedidos'),
      isPaid: z.boolean().optional().describe('true si el cliente ya pagó, false si está pendiente de cobro'),
      deliveryAddress: z.string().optional().describe('Dirección de entrega del pedido (calle, número, etc.)'),
    }),
    execute: async (params) => {
      try {
        if (params.deliveryAddress) {
          const { data: settings, error: settingsError } = await supabase.from('StoreSettings').select('pickupAddress').limit(1).maybeSingle();
          if (settingsError) throw settingsError;
          const normalized = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          const pickup = normalized((settings?.pickupAddress || '').split('(')[0]);
          const destination = normalized(params.deliveryAddress);
          if (pickup && (destination === pickup || destination.startsWith(`${pickup} `))) {
            return { success: false, code: 'PICKUP_ADDRESS_AS_DELIVERY', error: 'La dirección de entrega coincide con el punto de retiro. Pedí al cliente su domicilio de entrega y confirmalo antes de registrar el pedido.' };
          }
        }
        // 1. Validar producto, precio y disponibilidad antes de escribir
        console.log('Buscando producto:', params.product, 'ID:', params.productId);
        let { data: product, error: prodErr } = await supabase
          .from('Product')
          .select('id, price, cost, unitsPerPackage, name, active, stock')
          .eq('id', params.productId)
          .maybeSingle();

        // Si no encontró por ID, intentamos por nombre (fuzzy match simple)
        if (!product) {
          console.log('Producto no encontrado por ID, intentando por nombre...');
          const { data: searchResult } = await supabase
            .from('Product')
            .select('id, price, cost, unitsPerPackage, name, active, stock')
            .ilike('name', `%${params.product.split(' ')[0]}%`)
            .eq('active', true)
            .limit(1)
            .maybeSingle();

          product = searchResult;
        }

        if (prodErr || !product) {
          console.error('Producto no encontrado:', params.product);
          return { success: false, error: `El producto "${params.product}" no fue encontrado en el catálogo. Por favor, verificá el nombre.` };
        }

        if (!product.active) return { success: false, error: 'Este producto no está disponible actualmente.' };
        if (product.stock !== null && product.stock !== undefined && product.stock < params.quantity) {
          return { success: false, error: product.stock === 0
            ? 'Actualmente nos quedamos sin stock de este producto, pero en estos días lo vamos a estar renovando y vamos a avisar por Instagram.'
            : `Actualmente quedan ${product.stock} packs de este producto. Preguntá si quiere ajustar la cantidad.`, code: 'INSUFFICIENT_STOCK' };
        }
        const totalAmount = product.price * params.quantity;

        // 2. Buscar o crear el cliente
        console.log('Creando pedido para:', params.customerName, 'WhatsApp:', params.whatsapp, 'Dirección:', params.deliveryAddress);
        let customerId: string | null = null;

        if (params.whatsapp) {
          const { data: existing } = await supabase
            .from('Customer')
            .select('id, name, address')
            .eq('whatsapp', params.whatsapp)
            .maybeSingle();

          if (existing) {
            console.log('Cliente existente encontrado:', existing.id);
            customerId = existing.id;
            
            // Actualizar nombre y dirección si cambiaron
            const updates: any = { updatedAt: new Date().toISOString() };
            let needUpdate = false;
            if (existing.name !== params.customerName && params.customerName.length > 3) {
              updates.name = params.customerName;
              needUpdate = true;
            }
            if (params.deliveryAddress && existing.address !== params.deliveryAddress && params.deliveryAddress.length > 3) {
              updates.address = params.deliveryAddress;
              needUpdate = true;
            }
            if (needUpdate) {
              await supabase
                .from('Customer')
                .update(updates)
                .eq('id', customerId);
            }
          } else {
            console.log('Creando nuevo cliente...');
            const { data: newCustomer, error: custErr } = await supabase
              .from('Customer')
              .insert({ 
                name: params.customerName, 
                whatsapp: params.whatsapp,
                address: params.deliveryAddress || null
              })
              .select('id')
              .single();
            if (custErr) throw custErr;
            customerId = newCustomer!.id;
          }
        } else {
          // Sin whatsapp: crear cliente anónimo
          const { data: newCustomer, error: custErr } = await supabase
            .from('Customer')
            .insert({ 
              name: params.customerName,
              address: params.deliveryAddress || null
            })
            .select('id')
            .single();
          if (custErr) throw custErr;
          customerId = newCustomer!.id;
        }

        // 3. Obtener el siguiente orderNumber
        const { data: maxOrder } = await supabase
          .from('Order')
          .select('orderNumber')
          .order('orderNumber', { ascending: false })
          .limit(1);

        const nextNumber = (maxOrder?.[0]?.orderNumber || 0) + 1;
        console.log('Número de pedido asignado:', nextNumber);

        // 4. Crear el pedido
        const newOrderId = randomUUID();
        const { data: order, error: orderErr } = await supabase
          .from('Order')
          .insert({
            id: newOrderId,
            customerName: params.customerName,
            whatsapp: params.whatsapp || '',
            customerId,
            productId: product.id,
            product: product.name,
            quantity: params.quantity,
            unitPrice: product.price,
            unitCost: product.cost,
            totalAmount,
            isPaid: params.isPaid ?? false,
            status: 'PENDING',
            orderNumber: nextNumber,
            deliverySequence: nextNumber,
            deliveryAddress: params.deliveryAddress || null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })
          .select('id, orderNumber, product, quantity, totalAmount, isPaid, promoDiscountPercent')
          .single();

        if (orderErr) {
          console.error('Error al insertar el pedido:', orderErr);
          throw orderErr;
        }

        console.log('Pedido creado exitosamente:', order.orderNumber);

        return {
          success: true,
          order,
          promotions: await readOrderPromotion(order.id, params.whatsapp || ''),
          promotionAction: 'created',
          message: `✅ Pedido #${order!.orderNumber} registrado: ${order!.quantity}x ${order!.product} ($${order!.totalAmount?.toLocaleString()}) para ${params.customerName}.${order!.isPaid ? ' 💰 Marcado como pagado.' : ' ⏳ Pendiente de cobro.'}`,
        };
      } catch (error: any) {
        if (error.message === 'JUANI_STOCK_INSUFFICIENT') {
          return { success: false, code: 'INSUFFICIENT_STOCK', error: 'El stock cambió mientras registrábamos el pedido y ya no alcanza para esa cantidad. Volvé a consultar el catálogo; si está en cero, avisá que actualmente nos quedamos sin stock, en estos días lo vamos a estar renovando y vamos a avisar por Instagram.' };
        }
        console.error('Error en crear_pedido:', error);
        return {
          success: false,
          error: `Error técnico al crear el pedido: ${error.message || 'Desconocido'}`,
        };
      }
    },
  }),

  verificar_pedidos_pendientes: tool({
    description: 'Verifica si un número de WhatsApp ya tiene pedidos pendientes (status PENDING) en el sistema.',
    inputSchema: z.object({
      whatsapp: z.string().describe('Número de WhatsApp a verificar (sin prefijo ni sufijos)'),
    }),
    execute: async (params) => {
      try {
        console.log('Verificando pedidos pendientes para:', params.whatsapp);
        const { data, error } = await supabase
          .from('Order')
          .select('id, orderNumber, product, quantity, totalAmount, status, createdAt')
          .eq('whatsapp', params.whatsapp)
          .eq('status', 'PENDING')
          .order('createdAt', { ascending: false });

        if (error) throw error;

        return {
          hasPendingOrders: data && data.length > 0,
          pendingOrders: data || [],
        };
      } catch (error: any) {
        console.error('Error en verificar_pedidos_pendientes:', error.message);
        return { error: 'No se pudo verificar el estado de los pedidos.' };
      }
    },
  }),

  buscar_cliente_por_whatsapp: tool({
    description: 'Busca a un cliente en la base de datos usando su número de WhatsApp. Útil para verificar si ya tenemos su nombre y dirección.',
    inputSchema: z.object({
      whatsapp: z.string().describe('Número de WhatsApp a verificar (sin prefijo +)'),
    }),
    execute: async (params) => {
      try {
        const { data, error } = await supabase
          .from('Customer')
          .select('id, name, address, whatsapp')
          .eq('whatsapp', params.whatsapp)
          .maybeSingle();

        if (error) throw error;
        return { exists: !!data, customer: data };
      } catch (error: any) {
        console.error('Error buscando cliente:', error.message);
        return { error: 'No se pudo buscar al cliente.' };
      }
    },
  }),

  buscar_ultimo_pedido: tool({
    description: 'Busca el último pedido (o los más recientes) realizado por un número de WhatsApp. Útil para consultar estado o para modificar un pedido recién hecho.',
    inputSchema: z.object({
      whatsapp: z.string().describe('Número de WhatsApp del cliente (sin prefijo +)'),
    }),
    execute: async (params) => {
      try {
        const { data, error } = await supabase
          .from('Order')
          .select('id, orderNumber, product, quantity, totalAmount, status, isPaid, deliveryAddress, createdAt')
          .eq('whatsapp', params.whatsapp)
          .order('createdAt', { ascending: false })
          .limit(3);

        if (error) throw error;
        return { orders: data || [] };
      } catch (error: any) {
        console.error('Error buscando último pedido:', error.message);
        return { error: 'No se pudieron buscar los pedidos.' };
      }
    },
  }),

  modificar_pedido: tool({
    description: 'Modifica un pedido existente (solo si su estado es PENDING). Permite cambiar cantidad, dirección o marcarlo como CANCELLED.',
    inputSchema: z.object({
      orderId: z.string().describe('UUID del pedido o el Número de Pedido corto (ej: "55")'),
      quantity: z.number().int().positive().optional().describe('Nueva cantidad de paquetes'),
      deliveryAddress: z.string().optional().describe('Nueva dirección de entrega'),
      status: z.enum(['PENDING', 'CANCELLED']).optional().describe('Para cancelar el pedido, envía CANCELLED'),
    }),
    execute: async (params) => {
      try {
        // Buscar el pedido por UUID o por orderNumber
        let query = supabase.from('Order').select('id, quantity, unitPrice, status, whatsapp');
        
        const parsedNumber = parseInt(String(params.orderId), 10);
        // Si el parámetro es puramente numérico (ej: "55" o 55), buscar por orderNumber
        if (!isNaN(parsedNumber) && String(parsedNumber) === String(params.orderId)) {
          query = query.eq('orderNumber', parsedNumber);
        } else {
          query = query.eq('id', params.orderId);
        }

        const { data: order, error: orderErr } = await query.maybeSingle();
          
        if (orderErr || !order) return { success: false, error: 'Pedido no encontrado.' };
        if (order.status !== 'PENDING') {
           return { success: false, error: 'Solo se pueden modificar pedidos en estado PENDING.' };
        }

        const updates: any = { updatedAt: new Date().toISOString() };
        if (params.quantity !== undefined && (!Number.isInteger(params.quantity) || params.quantity < 1)) {
          return { success: false, error: 'La cantidad debe ser un número entero mayor que cero.' };
        }
        if (params.quantity !== undefined && params.quantity !== order.quantity) {
          if (typeof order.unitPrice !== 'number' || !Number.isFinite(order.unitPrice) || order.unitPrice < 0) {
            return { success: false, error: 'Este pedido no tiene precio por pack registrado. No se puede cambiar la cantidad sin verificar el precio original; no se usará el precio actual del catálogo.' };
          }
          updates.quantity = params.quantity;
          updates.totalAmount = params.quantity * order.unitPrice;
        }
        if (params.deliveryAddress !== undefined) updates.deliveryAddress = params.deliveryAddress;
        if (params.status !== undefined) updates.status = params.status;

        const { data: updatedOrder, error: updateErr } = await supabase
          .from('Order')
          .update(updates)
          .eq('id', order.id)
          .select('id, orderNumber, product, quantity, totalAmount, status, deliveryAddress')
          .single();

        if (updateErr?.message === 'JUANI_STOCK_INSUFFICIENT') return { success: false, code: 'INSUFFICIENT_STOCK', error: 'No hay stock suficiente para aumentar la cantidad. Consultá el catálogo actualizado. Si está en cero, avisá que actualmente nos quedamos sin stock, en estos días lo vamos a estar renovando y vamos a avisar por Instagram.' };
        if (updateErr) throw updateErr;

        return {
          success: true,
          order: updatedOrder,
          promotions: await readOrderPromotion(updatedOrder.id, order.whatsapp || ''),
          promotionAction: 'updated',
          message: `✅ Pedido #${updatedOrder.orderNumber} modificado exitosamente.`
        };
      } catch (error: any) {
        console.error('Error modificando pedido:', error.message);
        return { success: false, error: 'Error técnico al modificar el pedido.' };
      }
    },
  }),
};
