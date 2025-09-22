const express = require('express');
const { auth } = require('../middleware/auth');
const { pool } = require('../config/database');

const router = express.Router();

// Get user profile
router.get('/profile', auth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const user = await pool.query(
      'SELECT id, username, email, first_name, last_name, phone, address, is_seller, created_at FROM users WHERE id = $1',
      [userId]
    );

    if (user.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json(user.rows[0]);

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get user's products
router.get('/my-products', auth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const products = await pool.query(`
      SELECT p.*, c.name as category_name
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.seller_id = $1
      ORDER BY p.created_at DESC
    `, [userId]);

    res.json(products.rows);

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update user profile
router.put('/profile', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { username, first_name, last_name, phone, address } = req.body;

    // Check if username is already taken by another user
    if (username) {
      const existingUser = await pool.query(
        'SELECT id FROM users WHERE username = $1 AND id != $2',
        [username, userId]
      );
      
      if (existingUser.rows.length > 0) {
        return res.status(400).json({ message: 'Username is already taken' });
      }
    }

    const updatedUser = await pool.query(`
      UPDATE users 
      SET username = $1, first_name = $2, last_name = $3, phone = $4, address = $5, updated_at = NOW()
      WHERE id = $6
      RETURNING id, username, email, first_name, last_name, phone, address, is_seller, created_at
    `, [username, first_name, last_name, phone, address, userId]);

    if (updatedUser.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json(updatedUser.rows[0]);

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update user to become seller
router.patch('/become-seller', auth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const updatedUser = await pool.query(`
      UPDATE users 
      SET is_seller = true, updated_at = NOW()
      WHERE id = $1
      RETURNING id, username, email, first_name, last_name, phone, address, is_seller, created_at
    `, [userId]);

    if (updatedUser.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json(updatedUser.rows[0]);

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
