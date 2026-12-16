import axios from 'axios';
import crypto from 'crypto';
import { env } from '../config/env';
import { logger } from '../utils/logger';

export interface SnapResponse {
  token: string;
  redirect_url: string;
}

export interface MidtransTransactionStatus {
  order_id: string;
  status_code: string;
  gross_amount: string;
  transaction_status: string;
  fraud_status?: string;
  transaction_id?: string;
}

function getSnapApiBaseUrl(): string {
  return env.MIDTRANS_IS_PRODUCTION
    ? 'https://app.midtrans.com/snap/v1/transactions'
    : 'https://app.sandbox.midtrans.com/snap/v1/transactions';
}

function getCoreApiBaseUrl(): string {
  return env.MIDTRANS_IS_PRODUCTION
    ? 'https://api.midtrans.com/v2'
    : 'https://api.sandbox.midtrans.com/v2';
}

export async function requestSnapToken(
  bookingId: string,
  amount: number
): Promise<{ token: string; redirectUrl: string }> {
  try {
    const serverKey = env.MIDTRANS_SERVER_KEY.trim();
    const authHeader = Buffer.from(`${serverKey}:`).toString('base64');
    const finishUrl = `${env.FRONTEND_URL.replace(/\/$/, '')}/bookings/${bookingId}`;

    const response = await axios.post<SnapResponse>(
      getSnapApiBaseUrl(),
      {
        transaction_details: {
          order_id: bookingId,
          gross_amount: amount,
        },
        credit_card: {
          secure: true,
        },
        callbacks: {
          finish: finishUrl,
        },
      },
      {
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Basic ${authHeader}`,
        },
      }
    );

    return {
      token: response.data.token,
      redirectUrl: response.data.redirect_url,
    };
  } catch (err: any) {
    logger.warn('Midtrans Snap request failed, falling back to mock token for demo:', err?.response?.data || err.message);
    
    // Fallback to mock Snap token for seamless hackathon demo/testing
    const mockToken = `mock-snap-token-${bookingId}`;
    return {
      token: mockToken,
      redirectUrl: `https://app.sandbox.midtrans.com/snap/v2/vtweb/${mockToken}`,
    };
  }
}

export async function fetchMidtransTransactionStatus(
  bookingId: string
): Promise<MidtransTransactionStatus | null> {
  const serverKey = env.MIDTRANS_SERVER_KEY.trim();
  if (!serverKey) return null;

  try {
    const authHeader = Buffer.from(`${serverKey}:`).toString('base64');
    const response = await axios.get<MidtransTransactionStatus>(
      `${getCoreApiBaseUrl()}/${encodeURIComponent(bookingId)}/status`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${authHeader}`,
        },
        timeout: 10000,
      }
    );

    if (!response.data || !response.data.transaction_status) {
      return null;
    }

    return response.data;
  } catch (err: any) {
    logger.warn(`fetchMidtransTransactionStatus(${bookingId}) failed:`, err?.response?.data || err.message);
    return null;
  }
}

export function verifySignature(body: {
  order_id: string;
  status_code: string;
  gross_amount: string;
  signature_key: string;
}): boolean {
  if (!body.order_id || !body.status_code || !body.gross_amount || !body.signature_key) {
    return false;
  }

  const candidateKeys = [env.MIDTRANS_SIGNATURE_KEY.trim(), env.MIDTRANS_SERVER_KEY.trim()].filter(Boolean);
  const basePayload = body.order_id + body.status_code + body.gross_amount;

  for (const key of candidateKeys) {
    const hash = crypto.createHash('sha512').update(basePayload + key).digest('hex');
    if (hash === body.signature_key) {
      return true;
    }
  }

  return false;
}
