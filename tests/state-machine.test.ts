import { describe, expect, it } from "vitest";
import { AppError } from "../src/core/errors.js";
import {
  assertRoleCanTransition,
  assertTransitionAllowed,
  type OrderStatus,
} from "../src/modules/orders/state-machine.js";

describe("Order state machine", () => {
  it("allows all legal forward transitions", () => {
    const pairs: Array<[OrderStatus, OrderStatus]> = [
      ["PLACED", "ACCEPTED"],
      ["PLACED", "CANCELLED"],
      ["ACCEPTED", "READY"],
      ["ACCEPTED", "CANCELLED"],
      ["READY", "PICKED_UP"],
      ["READY", "CANCELLED"],
      ["PICKED_UP", "DELIVERED"],
    ];

    for (const [from, to] of pairs) {
      expect(() => assertTransitionAllowed(from, to)).not.toThrow();
    }
  });

  it("rejects illegal jumps and transitions from terminal states", () => {
    const illegal: Array<[OrderStatus, OrderStatus]> = [
      ["PLACED", "READY"],
      ["PLACED", "PICKED_UP"],
      ["PLACED", "DELIVERED"],
      ["ACCEPTED", "PICKED_UP"],
      ["ACCEPTED", "DELIVERED"],
      ["READY", "ACCEPTED"],
      ["PICKED_UP", "CANCELLED"],
      ["DELIVERED", "CANCELLED"],
      ["DELIVERED", "PLACED"],
      ["CANCELLED", "ACCEPTED"],
      ["PLACED", "PLACED"],
    ];

    for (const [from, to] of illegal) {
      expect(() => assertTransitionAllowed(from, to)).toThrowError(AppError);
    }
  });

  it("enforces role permissions on transitions", () => {
    // Customer can cancel PLACED/ACCEPTED, not READY/PICKED_UP, and cannot accept
    expect(() => assertRoleCanTransition("customer", "PLACED", "CANCELLED")).not.toThrow();
    expect(() => assertRoleCanTransition("customer", "ACCEPTED", "CANCELLED")).not.toThrow();
    expect(() => assertRoleCanTransition("customer", "READY", "CANCELLED")).toThrowError(AppError);
    expect(() => assertRoleCanTransition("customer", "PLACED", "ACCEPTED")).toThrowError(AppError);

    // Restaurant can accept/ready/cancel, not pickup/deliver
    expect(() => assertRoleCanTransition("restaurant", "PLACED", "ACCEPTED")).not.toThrow();
    expect(() => assertRoleCanTransition("restaurant", "ACCEPTED", "READY")).not.toThrow();
    expect(() => assertRoleCanTransition("restaurant", "READY", "PICKED_UP")).toThrowError(AppError);

    // Rider can pickup/deliver, not accept/ready/cancel
    expect(() => assertRoleCanTransition("rider", "READY", "PICKED_UP")).not.toThrow();
    expect(() => assertRoleCanTransition("rider", "PICKED_UP", "DELIVERED")).not.toThrow();
    expect(() => assertRoleCanTransition("rider", "PLACED", "ACCEPTED")).toThrowError(AppError);
    expect(() => assertRoleCanTransition("rider", "PLACED", "CANCELLED")).toThrowError(AppError);
  });
});
