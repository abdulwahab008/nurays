import { Request, Response } from 'express';
import { confirmPayout } from '../services/payout-log.service';
import { getPayoutStatement as getStatement } from '../services/weekly-payout.service';
import { sendStatement } from './payout-statement';
import { qstr } from '../utils/query';
import sellerService from '../services/seller.service';
import * as publicSellerService from '../services/public-seller.service';
import { AppError } from '../middleware/errorHandler';
import { currentSellerId } from '../middleware/auth.middleware';
import { getInvoice, listInvoices } from '../services/commission-invoice.service';

export const getCurrentSeller = async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError('Authentication required', 401, 'AUTH_REQUIRED');
  }

  const profile = await sellerService.getSellerProfile(req.user.userId);

  res.status(200).json({
    success: true,
    data: profile,
  });
};

export const updateCurrentSeller = async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError('Authentication required', 401, 'AUTH_REQUIRED');
  }

  const profile = await sellerService.updateSellerProfile(req.user.userId, req.body, { ip: req.ip });

  res.status(200).json({
    success: true,
    data: profile,
    message: 'Seller profile updated successfully',
  });
};

export const getCommunityDelivery = async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError('Authentication required', 401, 'AUTH_REQUIRED');
  }

  const data = await sellerService.getCommunityDelivery(req.user.userId);

  res.status(200).json({ success: true, data });
};

export const setCommunityDelivery = async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError('Authentication required', 401, 'AUTH_REQUIRED');
  }

  const data = await sellerService.setCommunityDelivery(req.user.userId, req.body.terms);

  res.status(200).json({
    success: true,
    data,
    message: 'Community delivery terms saved',
  });
};

export const registerAsSeller = async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError('Authentication required', 401, 'AUTH_REQUIRED');
  }

  // The service refuses a second application (400 SELLER_ALREADY_EXISTS) unless the first was rejected.
  const result = await sellerService.registerAsSeller(req.user.userId, req.body);

  res.status(201).json({
    success: true,
    data: result,
    message: 'Application submitted for review',
  });
};

export const getSellerDashboard = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);

  const dashboard = await sellerService.getSellerDashboard(sellerId);

  res.status(200).json({
    success: true,
    data: dashboard,
  });
};

export const getSellerAnalytics = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);

  const period = qstr(req.query.period) || '30d';
  const analytics = await sellerService.getSellerAnalytics(sellerId, period);

  res.status(200).json({
    success: true,
    data: analytics,
  });
};

export const requestPayout = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);

  const result = await sellerService.requestPayout(sellerId, req.body, { ip: req.ip });

  res.status(201).json({
    success: true,
    data: result,
    message: 'Payout request submitted successfully',
  });
};

export const getPayoutHistory = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);

  const payouts = await sellerService.getPayoutHistory(sellerId);

  res.status(200).json({
    success: true,
    data: payouts,
  });
};

/** One of this kitchen's payouts, order by order (?format=csv for a spreadsheet). */
export const getPayoutStatement = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);
  const statement = await getStatement(String(req.params.id), { sellerId });
  sendStatement(res, statement, req.query.format);
};

/** The kitchen's monthly commission invoices from Nuray. */
export const getInvoices = async (req: Request, res: Response) => {
  res.status(200).json({ success: true, data: await listInvoices(await currentSellerId(req)) });
};

export const getInvoiceForMonth = async (req: Request, res: Response) => {
  res.status(200).json({ success: true, data: await getInvoice(await currentSellerId(req), String(req.params.month)) });
};

export const toggleStoreLive = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);

  const result = await sellerService.toggleStoreStatus(sellerId);

  res.status(200).json({
    success: true,
    data: result,
    message: result.message,
  });
};

export const getPublicSellers = async (req: Request, res: Response) => {
  const { sellers, pagination } = await publicSellerService.listPublicSellers(req.query);

  res.status(200).json({
    success: true,
    data: sellers,
    count: sellers.length,
    pagination,
  });
};

export const getPublicSellerById = async (req: Request, res: Response) => {
  const num = (v: unknown) => (typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const result = await publicSellerService.getPublicSeller(req.params.id, {
    lat: num(req.query.customerLat),
    lng: num(req.query.customerLng),
    communityId: typeof req.query.communityId === 'string' ? req.query.communityId : null,
  });

  res.status(200).json({
    success: true,
    data: result,
  });
};



/** The kitchen answers whether a sent payout reached its account: `received`, or `not-received` with a note (alerts the admins). */
export const confirmPayoutReceipt = async (req: Request, res: Response) => {
  const sellerId = await currentSellerId(req);
  const answer = req.path.endsWith('/not-received') ? 'not_received' : 'received';
  const result = await confirmPayout(sellerId, req.user!.userId, String(req.params.id), answer, typeof req.body?.note === 'string' ? req.body.note : undefined);
  res.status(200).json({ success: true, data: result });
};
