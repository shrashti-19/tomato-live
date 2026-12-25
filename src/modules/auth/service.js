import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { pool } from '../../db/pool.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/app-error.js';
import { validateLogin, validateRegistration } from './validation.js';

const passwordRounds = 12;

export function hashPassword(password) {
  return bcrypt.hash(password, passwordRounds);
}

export function createAccessToken(user) {
  return jwt.sign(
    { role: user.role },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: '1h',
      subject: user.id,
    },
  );
}

export async function register(body) {
  const input = validateRegistration(body);
  const passwordHash = await hashPassword(input.password);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, role, created_at, updated_at`,
      [input.name, input.email, passwordHash, input.role],
    );

    if (input.role === 'rider') {
      await client.query(
        'INSERT INTO riders (user_id) VALUES ($1)',
        [result.rows[0].id],
      );
    } else if (input.role === 'restaurant') {
      await client.query(
        'INSERT INTO restaurants (id) VALUES ($1)',
        [result.rows[0].id],
      );
    }

    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Registration transaction rollback failed:', rollbackError.message);
    }

    if (error.code === '23505' && error.constraint === 'users_email_unique_idx') {
      throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'An account with this email already exists');
    }

    throw error;
  } finally {
    client.release();
  }
}

export async function login(body) {
  const input = validateLogin(body);
  const result = await pool.query(
    `SELECT id, name, email, password_hash, role, created_at, updated_at
     FROM users
     WHERE LOWER(email) = $1`,
    [input.email],
  );
  const user = result.rows[0];

  if (!user || !(await bcrypt.compare(input.password, user.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  }

  const token = createAccessToken(user);

  return {
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
  };
}
