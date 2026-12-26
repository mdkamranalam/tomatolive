import type { UserRole } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export type PaymentStatus = "PENDING" | "SUCCEEDED" | "FAILED";

export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_ALLOWED_TARGETS: Record<UserRole, readonly OrderStatus[]> = {
  customer: ["CANCELLED"],
  restaurant: ["ACCEPTED", "READY", "CANCELLED"],
  rider: ["PICKED_UP", "DELIVERED"],
  admin: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
};

export function assertTransitionAllowed(from: OrderStatus, to: OrderStatus): void {
  if (from === to) {
    throw new AppError(
      409,
      "INVALID_STATE_TRANSITION",
      `Order is already in status ${from}`,
      { from, to },
    );
  }

  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new AppError(
      409,
      "INVALID_STATE_TRANSITION",
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed },
    );
  }
}

export function assertRoleCanTransition(
  role: UserRole,
  from: OrderStatus,
  to: OrderStatus,
): void {
  const allowedTargets = ROLE_ALLOWED_TARGETS[role];
  if (!allowedTargets.includes(to)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      `Role '${role}' cannot transition an order to ${to}`,
      { role, to },
    );
  }

  // Customers may only cancel before food is ready / picked up
  if (role === "customer" && to === "CANCELLED" && !["PLACED", "ACCEPTED"].includes(from)) {
    throw new AppError(
      409,
      "CANCELLATION_NOT_ALLOWED",
      `Customers cannot cancel an order once it is ${from}`,
      { from, to },
    );
  }
}
