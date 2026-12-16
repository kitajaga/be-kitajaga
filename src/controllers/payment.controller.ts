import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/database';
import * as paymentService from '../services/payment.service';
import { transitionBooking } from '../services/booking.service';
import { success, error } from '../utils/apiResponse';
import { BookingStatus, BookingType, PaymentStatus } from '@prisma/client';
import { logger } from '../utils/logger';
import { emitBookingStatusUpdate } from '../sockets';

const FLAT_RATE_AMOUNT = 150000;

export async function charge(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bookingId } = req.body;

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      error(res, 'Booking tidak ditemukan', 'NOT_FOUND', 404);
      return;
    }

    if (booking.userId !== req.user!.id) {
      error(res, 'Anda tidak memiliki akses untuk booking ini', 'FORBIDDEN', 403);
      return;
    }

    // Check existing payment
    let payment = await prisma.payment.findUnique({
      where: { bookingId },
    });

    if (payment) {
      // If payment is already paid or held, return success details directly
      if (payment.status === PaymentStatus.held || payment.status === PaymentStatus.released) {
        success(res, {
          transactionId: payment.midtransTransactionId || payment.id,
          snapToken: payment.snapToken,
          redirectUrl: payment.snapRedirectUrl,
          qrCodeUrl: payment.snapRedirectUrl, // compatibility fallback
          status: payment.status,
        });
        return;
      }
      
      // If pending and has snap token, return it
      if (payment.status === PaymentStatus.pending && payment.snapToken) {
        success(res, {
          transactionId: payment.id,
          snapToken: payment.snapToken,
          redirectUrl: payment.snapRedirectUrl,
          qrCodeUrl: payment.snapRedirectUrl,
          status: payment.status,
        });
        return;
      }
    }

    // Request new Snap Token
    const snapDetails = await paymentService.requestSnapToken(bookingId, FLAT_RATE_AMOUNT);

    if (payment) {
      // Update existing pending/failed payment
      payment = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.pending,
          amount: FLAT_RATE_AMOUNT,
          snapToken: snapDetails.token,
          snapRedirectUrl: snapDetails.redirectUrl,
        },
      });
    } else {
      // Create new payment record
      payment = await prisma.payment.create({
        data: {
          bookingId,
          amount: FLAT_RATE_AMOUNT,
          status: PaymentStatus.pending,
          snapToken: snapDetails.token,
          snapRedirectUrl: snapDetails.redirectUrl,
        },
      });
    }

    success(res, {
      transactionId: payment.id,
      snapToken: payment.snapToken,
      redirectUrl: payment.snapRedirectUrl,
      qrCodeUrl: payment.snapRedirectUrl,
      status: payment.status,
    }, 201);
  } catch (err) {
    next(err);
  }
}

async function applyMidtransTransactionStatus(
  bookingId: string,
  transactionStatus: string,
  fraudStatus?: string,
  transactionId?: string
): Promise<void> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { payment: true },
  });

  if (!booking) return;

  const isSuccess =
    transactionStatus === 'settlement' ||
    (transactionStatus === 'capture' && fraudStatus === 'accept');

  const isFailure = ['deny', 'cancel', 'expire', 'failure'].includes(transactionStatus);

  if (isSuccess) {
    if (
      booking.payment &&
      (booking.payment.status === PaymentStatus.held || booking.payment.status === PaymentStatus.released)
    ) {
      return;
    }

    await prisma.payment.upsert({
      where: { bookingId },
      update: {
        status: PaymentStatus.held,
        midtransTransactionId: transactionId,
        paidAt: new Date(),
      },
      create: {
        bookingId,
        amount: FLAT_RATE_AMOUNT,
        status: PaymentStatus.held,
        midtransTransactionId: transactionId,
        paidAt: new Date(),
      },
    });

    if (booking.status === 'matched') {
      await transitionBooking(bookingId, 'paid');

      const finalStatus = booking.bookingType === BookingType.immediate ? 'in_progress' : 'scheduled';
      if (booking.bookingType === BookingType.immediate) {
        await transitionBooking(bookingId, 'in_progress');
        logger.info(`Immediate booking ${bookingId} transitioned to IN_PROGRESS`);
      } else {
        await transitionBooking(bookingId, 'scheduled');
        logger.info(`Scheduled booking ${bookingId} transitioned to SCHEDULED`);
      }

      emitBookingStatusUpdate(bookingId, {
        bookingId,
        status: finalStatus,
        paymentStatus: PaymentStatus.held,
        paidAt: new Date().toISOString(),
      });
    }
  } else if (isFailure) {
    if (booking.payment && booking.payment.status !== PaymentStatus.failed) {
      await prisma.payment.update({
        where: { bookingId },
        data: {
          status: PaymentStatus.failed,
          midtransTransactionId: transactionId,
        },
      });
    }

    if (booking.status === 'matched') {
      await transitionBooking(bookingId, 'payment_failed');
      logger.info(`Booking ${bookingId} transitioned to PAYMENT_FAILED`);

      emitBookingStatusUpdate(bookingId, {
        bookingId,
        status: 'payment_failed',
        paymentStatus: PaymentStatus.failed,
      });
    }
  }
}

export async function handleWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { order_id, transaction_status, fraud_status, transaction_id } = req.body;

    logger.info(`Midtrans Webhook received: Booking ${order_id}, Status: ${transaction_status}`);

    let verifiedTxStatus = transaction_status;
    let verifiedFraudStatus = fraud_status;
    let verifiedTxId = transaction_id;

    // Verify local SHA-512 signature; if mismatched (e.g. separate Midtrans Signature Secret Key),
    // verify authoritatively over HTTPS against Midtrans Core API /v2/{order_id}/status
    if (!paymentService.verifySignature(req.body as any)) {
      const authoritative = order_id
        ? await paymentService.fetchMidtransTransactionStatus(order_id)
        : null;

      if (!authoritative) {
        logger.warn(`Signature verification failed for webhook of booking ${order_id}`);
        error(res, 'Tanda tangan transaksi tidak valid', 'INVALID_SIGNATURE', 403);
        return;
      }

      verifiedTxStatus = authoritative.transaction_status;
      verifiedFraudStatus = authoritative.fraud_status;
      verifiedTxId = authoritative.transaction_id;
    }

    const booking = await prisma.booking.findUnique({
      where: { id: order_id },
    });

    if (!booking) {
      error(res, 'Booking tidak ditemukan', 'NOT_FOUND', 404);
      return;
    }

    await applyMidtransTransactionStatus(order_id, verifiedTxStatus, verifiedFraudStatus, verifiedTxId);

    success(res, { message: 'OK' });
  } catch (err) {
    next(err);
  }
}

export async function getStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bookingId } = req.params;

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId as string },
    });

    if (!booking) {
      error(res, 'Booking tidak ditemukan', 'NOT_FOUND', 404);
      return;
    }

    // Auth check: user owner or assigned caregiver can view status
    if (req.user!.role === 'user' && booking.userId !== req.user!.id) {
      error(res, 'Anda tidak memiliki akses untuk melihat status pembayaran ini', 'FORBIDDEN', 403);
      return;
    }

    if (req.user!.role === 'caregiver') {
      const caregiverProfile = await prisma.caregiver.findUnique({
        where: { userId: req.user!.id },
      });
      if (!caregiverProfile || booking.caregiverId !== caregiverProfile.id) {
        error(res, 'Anda tidak memiliki akses untuk melihat status pembayaran ini', 'FORBIDDEN', 403);
        return;
      }
    }

    let payment = await prisma.payment.findUnique({
      where: { bookingId: bookingId as string },
    });

    if (!payment) {
      error(res, 'Data pembayaran tidak ditemukan', 'NOT_FOUND', 404);
      return;
    }

    if (payment.status === PaymentStatus.pending) {
      const midtransStatus = await paymentService.fetchMidtransTransactionStatus(bookingId as string);
      if (midtransStatus) {
        await applyMidtransTransactionStatus(
          bookingId as string,
          midtransStatus.transaction_status,
          midtransStatus.fraud_status,
          midtransStatus.transaction_id
        );
        payment =
          (await prisma.payment.findUnique({
            where: { bookingId: bookingId as string },
          })) || payment;
      }
    }

    success(res, {
      status: payment.status,
      amount: payment.amount,
      paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    });
  } catch (err) {
    next(err);
  }
}

export async function mockSettle(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bookingId } = req.body;

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      error(res, 'Booking tidak ditemukan', 'NOT_FOUND', 404);
      return;
    }

    // Update payment record to held
    await prisma.payment.upsert({
      where: { bookingId },
      update: {
        status: PaymentStatus.held,
        paidAt: new Date(),
        midtransTransactionId: `mock-tx-${bookingId}`,
      },
      create: {
        bookingId,
        amount: FLAT_RATE_AMOUNT,
        status: PaymentStatus.held,
        paidAt: new Date(),
        midtransTransactionId: `mock-tx-${bookingId}`,
      },
    });

    // Transition booking status
    await transitionBooking(bookingId, 'paid');

    const finalStatus = booking.bookingType === BookingType.immediate ? 'in_progress' : 'scheduled';
    if (booking.bookingType === BookingType.immediate) {
      await transitionBooking(bookingId, 'in_progress');
    } else {
      await transitionBooking(bookingId, 'scheduled');
    }

    // Emit real-time status update via Socket.IO
    emitBookingStatusUpdate(bookingId, {
      bookingId,
      status: finalStatus,
      paymentStatus: PaymentStatus.held,
      paidAt: new Date().toISOString(),
    });

    success(res, {
      bookingId,
      status: 'paid',
      message: 'Bypass pembayaran (Mock Settle) sukses!',
    });
  } catch (err) {
    next(err);
  }
}

