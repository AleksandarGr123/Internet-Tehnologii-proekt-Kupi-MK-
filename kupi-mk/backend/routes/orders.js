const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { auth } = require('../middleware/auth');
const { createNotification } = require('./notifications');
const { sendMail } = require('../utils/mailer');

// =============================
// Orders Routes
// - Contains endpoints for creating orders, fetching history, and seller/admin views
// - Important files: orders table, order_items table, products table, users table
// - Authenticated routes use the `auth` middleware to attach `req.user.userId`
// =============================

// Create new order from cart (checkout)
router.post('/checkout', auth, async (req, res) => {
    const client = await pool.connect();
    
    try {
        await client.query('BEGIN');
        
        const userId = req.user.userId;
        const { 
            shippingAddress, 
            billingAddress, 
            phone, 
            paymentMethod = 'cash_on_delivery',
            notes 
        } = req.body;
        
        if (!shippingAddress || !phone) {
            return res.status(400).json({ 
                success: false, 
                message: 'Shipping address and phone are required' 
            });
        }
        
        // Get cart items with current prices
        const cartResult = await client.query(`
            SELECT 
                ci.id as cart_item_id,
                ci.product_id,
                ci.quantity,
                p.title,
                p.price,
                p.stock_quantity,
                p.is_active,
                p.seller_id
            FROM cart_items ci
            JOIN products p ON ci.product_id = p.id
            WHERE ci.user_id = $1 AND p.is_active = true
        `, [userId]);
        
        if (cartResult.rows.length === 0) {
            await client.query('ROLLBACK');           // cancel all changes
            return res.status(400).json({ 
                success: false, 
                message: 'Cart is empty' 
            });
        }
        
        const cartItems = cartResult.rows;
        
        // Validate stock availability
        for (const item of cartItems) {
            if (item.quantity > item.stock_quantity) {
                await client.query('ROLLBACK');
                return res.status(400).json({ 
                    success: false, 
                    message: `Insufficient stock for ${item.title}. Only ${item.stock_quantity} available.` 
                });
            }
        }
        
        // Calculate total amount
        const totalAmount = cartItems.reduce((sum, item) => sum + (parseFloat(item.price) * item.quantity), 0);
        
        // Create order - user informations
        const orderResult = await client.query(`
            INSERT INTO orders (user_id, total_amount, shipping_address, billing_address, phone, payment_method, notes)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
        `, [userId, totalAmount, shippingAddress, billingAddress || shippingAddress, phone, paymentMethod, notes]);
        
        const order = orderResult.rows[0];
        
        // Create order items 
        for (const item of cartItems) {
            // Add to order_items
            await client.query(`
                INSERT INTO order_items (order_id, product_id, quantity, price_at_time)
                VALUES ($1, $2, $3, $4)
            `, [order.id, item.product_id, item.quantity, item.price]);
            
            // Update product stock
            await client.query(`
                UPDATE products 
                SET stock_quantity = stock_quantity - $1 
                WHERE id = $2
            `, [item.quantity, item.product_id]);
        }
        
        // Clear cart
        await client.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
        
        await client.query('COMMIT');      //save everything
        
        // Create notifications for sellers (after commit so order exists)
        const sellerIds = [...new Set(cartItems.map(item => item.seller_id))];
        for (const sellerId of sellerIds) {
            const sellerItems = cartItems.filter(item => item.seller_id === sellerId);
            const sellerTotal = sellerItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
            const itemCount = sellerItems.length;
            
            const notificationMessage = `Имате нова нарачка за ${itemCount} ${itemCount === 1 ? 'производ' : 'производи'} во вредност од ${sellerTotal.toFixed(2)} ден.`;
            
            await createNotification(
                sellerId,
                'new_order',
                'Нова нарачка!',
                notificationMessage,
                order.id
            );
            
            // Send email to seller
            const sellerResult = await pool.query('SELECT email, first_name FROM users WHERE id = $1', [sellerId]);
            if (sellerResult.rows.length > 0) {
                const seller = sellerResult.rows[0];
                const productsList = sellerItems.map(item => 
                    `<li>${item.title} - ${item.quantity} x ${item.price} ден = ${(item.quantity * item.price).toFixed(2)} ден</li>`
                ).join('');
                
                sendMail({
                    to: seller.email,
                    subject: `🛍️ Нова нарачка #${order.id} - Kupi.mk`,
                    html: `
                        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                            <h2 style="color: #2563eb;">Здраво ${seller.first_name}!</h2>
                            <p>Имате нова нарачка! 🎉</p>
                            <div style="background: #f3f4f6; padding: 15px; border-radius: 8px; margin: 20px 0;">
                                <h3>Детали за нарачката:</h3>
                                <p><strong>Број на нарачка:</strong> #${order.id}</p>
                                <p><strong>Вкупно:</strong> ${sellerTotal.toFixed(2)} ден</p>
                                <p><strong>Производи:</strong></p>
                                <ul>${productsList}</ul>
                            </div>
                            <p>
                                <a href="${process.env.FRONTEND_URL}/seller-dashboard" 
                                   style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                                    Погледни ги сите нарачки
                                </a>
                            </p>
                            <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
                                Ова е автоматска порака од Kupi.mk
                            </p>
                        </div>
                    `,
                    text: `Здраво ${seller.first_name}! ${notificationMessage} Погледни на: ${process.env.FRONTEND_URL}/seller-dashboard`
                }).catch(err => console.error('Email send error:', err));
            }
        }
        
        res.json({
            success: true,
            message: 'Order placed successfully',
            order: {
                id: order.id,
                totalAmount: order.total_amount,
                status: order.status,
                createdAt: order.created_at
            }
        });
        
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error during checkout:', error);
        res.status(500).json({ success: false, message: 'Server error during checkout' });
    } finally {
        client.release();
    }
});

// Get user's order history
router.get('/history', auth, async (req, res) => {
    try {
        const userId = req.user.userId;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const offset = (page - 1) * limit;
        
        // Get orders with basic info
        const ordersResult = await pool.query(`
            SELECT 
                o.*,
                COUNT(oi.id) as item_count
            FROM orders o
            LEFT JOIN order_items oi ON o.id = oi.order_id
            WHERE o.user_id = $1
            GROUP BY o.id
            ORDER BY o.created_at DESC
            LIMIT $2 OFFSET $3
        `, [userId, limit, offset]);
        
        // Get order items for each order
        const ordersWithItems = await Promise.all(
            ordersResult.rows.map(async (order) => {
                const itemsResult = await pool.query(`
                    SELECT 
                        oi.*,
                        p.title as product_title,
                        p.images as product_images
                    FROM order_items oi
                    JOIN products p ON oi.product_id = p.id
                    WHERE oi.order_id = $1
                    ORDER BY oi.created_at
                `, [order.id]);
                // Parse shipping/billing address if stored as JSON string
                let shipping = order.shipping_address;
                let billing = order.billing_address;
                try {
                    if (typeof shipping === 'string') shipping = JSON.parse(shipping);
                } catch (e) {
                    // leave as-is
                }
                try {
                    if (typeof billing === 'string') billing = JSON.parse(billing);
                } catch (e) {
                    // leave as-is
                }

                return {
                    ...order,
                    shipping_address: shipping,
                    billing_address: billing,
                    items: itemsResult.rows
                };
            })
        );
        
        // Get total count for pagination
        const countResult = await pool.query(
            'SELECT COUNT(*) FROM orders WHERE user_id = $1',
            [userId]
        );
        
        res.json({
            success: true,
            orders: ordersWithItems,
            pagination: {
                page,
                limit,
                totalOrders: parseInt(countResult.rows[0].count),
                totalPages: Math.ceil(countResult.rows[0].count / limit)
            }
        });
    } catch (error) {
        console.error('Error fetching order history:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get specific order details
router.get('/:orderId', auth, async (req, res) => {
    try {
        const userId = req.user.userId;
        const orderId = req.params.orderId;
        
        // Get order details
        const orderResult = await pool.query(`
            SELECT * FROM orders 
            WHERE id = $1 AND user_id = $2
        `, [orderId, userId]);
        
        if (orderResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        
        const order = orderResult.rows[0];
        
        // Get order items
        const itemsResult = await pool.query(`
            SELECT 
                oi.*,
                p.title,
                p.images,
                p.description
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = $1
            ORDER BY oi.created_at
        `, [orderId]);
        // Parse addresses if needed
        let shipping = order.shipping_address;
        let billing = order.billing_address;
        try { if (typeof shipping === 'string') shipping = JSON.parse(shipping); } catch (e) {}
        try { if (typeof billing === 'string') billing = JSON.parse(billing); } catch (e) {}

        res.json({
            success: true,
            order: {
                ...order,
                shipping_address: shipping,
                billing_address: billing,
                items: itemsResult.rows
            }
        });
    } catch (error) {
        console.error('Error fetching order details:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Update order status (for user)
router.put('/:orderId/status', auth, async (req, res) => {
    try {
        const orderId = req.params.orderId;
        const { status } = req.body;
        
        const validStatuses = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];
        
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ 
                success: false, 
                message: 'Invalid status. Valid statuses: ' + validStatuses.join(', ') 
            });
        }
        
        // allow users to manage their own orders

        const userId = req.user.userId;
        
        if (status === 'cancelled') {
            // Only allow cancelling pending or confirmed orders
            const result = await pool.query(`
                UPDATE orders 
                SET status = $1, updated_at = CURRENT_TIMESTAMP 
                WHERE id = $2 AND user_id = $3 AND status IN ('pending', 'confirmed')
                RETURNING *
            `, [status, orderId, userId]);
            
            if (result.rows.length === 0) {
                return res.status(400).json({ 
                    success: false, 
                    message: 'Order cannot be cancelled or not found' 
                });
            }
            
            // Restore stock quantities when order is cancelled
            await pool.query(`
                UPDATE products 
                SET stock_quantity = stock_quantity + oi.quantity
                FROM order_items oi 
                WHERE products.id = oi.product_id AND oi.order_id = $1
            `, [orderId]);
            
            res.json({
                success: true,
                message: 'Order cancelled successfully',
                order: result.rows[0]
            });
        } else {
            const result = await pool.query(`
                UPDATE orders 
                SET status = $1, updated_at = CURRENT_TIMESTAMP 
                WHERE id = $2 AND user_id = $3
                RETURNING *
            `, [status, orderId, userId]);
            
            if (result.rows.length === 0) {
                return res.status(404).json({ 
                    success: false, 
                    message: 'Order not found' 
                });
            }
            
            res.json({
                success: true,
                message: `Order status updated to ${status}`,
                order: result.rows[0]
            });
        }
    } catch (error) {
        console.error('Error updating order status:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get order statistics (for dashboard)
router.get('/stats/summary', auth, async (req, res) => {
    try {
        const userId = req.user.userId;
        
        const result = await pool.query(`
            SELECT 
                COUNT(*) as total_orders,
                COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending_orders,
                COUNT(CASE WHEN status = 'delivered' THEN 1 END) as delivered_orders,
                COALESCE(SUM(total_amount), 0) as total_spent,
                COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_amount ELSE 0 END), 0) as total_completed
            FROM orders 
            WHERE user_id = $1
        `, [userId]);
        
        res.json({
            success: true,
            stats: result.rows[0]
        });
    } catch (error) {
        console.error('Error fetching order stats:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});




// Admin/Seller endpoints
// Get all orders (for seller dashboard) - only orders containing seller's products
router.get('/admin/all', auth, async (req, res) => {
    try {
        const sellerId = req.user.userId;
        
        // Gets informations about the products that are from that seller
    
        const ordersResult = await pool.query(`
            SELECT DISTINCT
                o.id,
                o.user_id,
                o.total_amount,
                o.status,
                o.shipping_address,
                o.billing_address,
                o.phone,
                o.payment_method,
                o.notes,
                o.created_at,
                o.updated_at,
                u.first_name,
                u.last_name,
                u.email,
                COUNT(oi.id) as item_count,
                STRING_AGG(p.title, ', ') as product_titles
            FROM orders o
            INNER JOIN order_items oi ON o.id = oi.order_id
            INNER JOIN products p ON oi.product_id = p.id
            INNER JOIN users u ON o.user_id = u.id
            WHERE p.seller_id = $1
            GROUP BY o.id, o.user_id, o.total_amount, o.status, o.shipping_address, 
                     o.billing_address, o.phone, o.payment_method, o.notes, 
                     o.created_at, o.updated_at, u.first_name, u.last_name, u.email
            ORDER BY o.created_at DESC
        `, [sellerId]);
        
        // Then get order items for each order
        const orders = [];
        for (const order of ordersResult.rows) {
            const itemsResult = await pool.query(`
                SELECT 
                    oi.id,
                    oi.product_id,
                    p.title as product_title,
                    oi.quantity,
                    oi.price_at_time,
                    CASE WHEN p.images IS NOT NULL AND array_length(p.images, 1) > 0 THEN p.images[1] ELSE NULL END as image_url
                FROM order_items oi
                INNER JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = $1 AND p.seller_id = $2
            `, [order.id, sellerId]);
            
            // Combine base order row with its items
            // Parse shipping/billing addresses
            let shipping = order.shipping_address;
            let billing = order.billing_address;
            try { if (typeof shipping === 'string') shipping = JSON.parse(shipping); } catch (e) {}
            try { if (typeof billing === 'string') billing = JSON.parse(billing); } catch (e) {}

            // Compute seller-specific total for this order (only items belonging to this seller)
            const sellerTotal = itemsResult.rows.reduce((sum, it) => sum + (parseFloat(it.price_at_time || 0) * (it.quantity || 0)), 0);

            orders.push({
                ...order,
                shipping_address: shipping,
                billing_address: billing,
                order_items: itemsResult.rows,
                seller_total: sellerTotal
            });
        }
        
        res.json({
            success: true,
            orders: orders
        });
    } catch (error) {
        console.error('Error fetching all orders:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Update order status (for seller dashboard)
router.put('/admin/:orderId/status', auth, async (req, res) => {
    const client = await pool.connect();  // се поврзува со базата
    try {
        await client.query('BEGIN');
        
        const { orderId } = req.params;
        const { status } = req.body;
        
        if (!status) {
            return res.status(400).json({ 
                success: false, 
                message: 'Status is required' 
            });
        }
        
        // Validate status
        const validStatuses = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ 
                success: false, 
                message: 'Invalid status value' 
            });
        }
        
        // Get current order
        const orderResult = await client.query(
            'SELECT id, status, user_id FROM orders WHERE id = $1',
            [orderId]
        );
        
        if (orderResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ 
                success: false, 
                message: 'Order not found' 
            });
        }
        
        const currentOrder = orderResult.rows[0];
        
        // If cancelling order, restore stock
        if (status === 'cancelled' && currentOrder.status !== 'cancelled') {
            const orderItemsResult = await client.query(`
                SELECT oi.product_id, oi.quantity
                FROM order_items oi
                WHERE oi.order_id = $1
            `, [orderId]);
            
            for (const item of orderItemsResult.rows) {
                await client.query(`
                    UPDATE products 
                    SET stock_quantity = stock_quantity + $1
                    WHERE id = $2
                `, [item.quantity, item.product_id]);
            }
        }
        
        // Update order status
        await client.query(
            'UPDATE orders SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [status, orderId]
        );
        
        // Create notification for buyer about status change
        const statusMessages = {
            'pending': 'Вашата нарачка е во очекување.',
            'confirmed': 'Вашата нарачка е потврдена!',
            'processing': 'Вашата нарачка се процесира.',
            'shipped': 'Вашата нарачка е испратена!',
            'delivered': 'Вашата нарачка е доставена!',
            'cancelled': 'Вашата нарачка е откажана.'
        };
        
        const notificationMessage = statusMessages[status] || `Статусот на вашата нарачка е променет на ${status}.`;
        
        await createNotification(
            currentOrder.user_id,
            'order_status_change',
            'Промена на статус на нарачка',
            notificationMessage,
            orderId
        );
        
        // Send email to buyer
        const buyerResult = await pool.query('SELECT email, first_name FROM users WHERE id = $1', [currentOrder.user_id]);
        if (buyerResult.rows.length > 0) {
            const buyer = buyerResult.rows[0];
            const statusEmojis = {
                'confirmed': '✅',
                'processing': '⚙️',
                'shipped': '🚚',
                'delivered': '📦',
                'cancelled': '❌',
                'pending': '⏳'
            };
            
            sendMail({
                to: buyer.email,
                subject: `${statusEmojis[status] || '📋'} Промена на статус - Нарачка #${orderId}`,
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                        <h2 style="color: #2563eb;">Здраво ${buyer.first_name}!</h2>
                        <p>Статусот на вашата нарачка е променет.</p>
                        <div style="background: #f3f4f6; padding: 15px; border-radius: 8px; margin: 20px 0;">
                            <p><strong>Број на нарачка:</strong> #${orderId}</p>
                            <p><strong>Нов статус:</strong> <span style="color: #2563eb; font-weight: bold;">${statusEmojis[status] || ''} ${status.toUpperCase()}</span></p>
                            <p style="margin-top: 15px;">${notificationMessage}</p>
                        </div>
                        <p>
                            <a href="${process.env.FRONTEND_URL}/orders" 
                               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                                Погледни ја мојата нарачка
                            </a>
                        </p>
                        <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
                            Ова е автоматска порака од Kupi.mk
                        </p>
                    </div>
                `,
                text: `Здраво ${buyer.first_name}! ${notificationMessage} Погледни на: ${process.env.FRONTEND_URL}/orders`
            }).catch(err => console.error('Email send error:', err));
        }
        
        await client.query('COMMIT');
        
        res.json({
            success: true,
            message: `Order status updated to ${status}`,
            orderId: orderId,
            newStatus: status
        });
        
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating order status:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    } finally {
        client.release();
    }
});

module.exports = router;