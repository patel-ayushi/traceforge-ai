# Orderly — E-commerce Order Management System

Product Requirements Document · Version 2.0 · Owner: Digital Commerce

## 1. Background

Northwind Outfitters sells outdoor apparel through its web storefront, mobile app and 140 retail stores. Orders are currently captured by a legacy monolith that oversells inventory during promotions and cannot reconcile payments automatically. Orderly will become the system of record for orders across all channels.

## 2. Business Objectives

- Eliminate inventory overselling, which currently causes roughly 3% of promotional orders to be cancelled.
- Reduce manual payment reconciliation effort by 80%.
- Support flash-sale promotions without checkout outages.

## 3. Functional Requirements

- Customers must be able to place orders from the web storefront, the mobile app and in-store point-of-sale terminals.
- The system must reserve inventory at checkout and release reservations that are not paid within 15 minutes.
- The system must authorize and capture card payments through Stripe; card data must never be stored by Orderly.
- Checkout requests must be idempotent so that client retries never create duplicate orders or duplicate charges.
- The system must manage the order lifecycle: placed, paid, allocated, shipped, delivered, cancelled and returned.
- The system must send fulfilment requests to the third-party logistics (3PL) provider and process shipment status webhooks.
- Customers must be able to request returns within 30 days of delivery; approved returns trigger refunds through Stripe.
- Customer service agents must be able to search orders by order number, email address and phone number.
- The system must emit order events for the analytics data warehouse and the loyalty platform.
- Finance must receive a daily reconciliation report matching captured payments to orders.

## 4. Business Rules

- An order may only be marked shipped after payment has been captured.
- Inventory must never be oversold, including during flash sales.
- Partial shipments are allowed; each shipment must reference the order lines it contains.
- Refunds must not exceed the captured amount for an order.

## 5. Non-Functional Requirements

- The checkout API must respond within 400 ms at p95.
- The system must handle a peak of 1,200 orders per minute during flash sales.
- The business expects 4 million orders per year, growing 30% annually.
- Order services must provide 99.9% monthly availability.
- Order and payment records must be strongly consistent.
- Recovery point objective (RPO) of 1 minute and recovery time objective (RTO) of 30 minutes.

## 6. Security and Compliance

- PCI DSS scope must be minimized by using Stripe-hosted payment elements and tokens.
- Customer personal data for EU customers must be handled in accordance with GDPR, including erasure requests.
- Order and payment audit records must be retained for 7 years and be tamper-evident.
- Staff access must use the corporate Okta identity provider with role-based access control.

## 7. Operational Requirements

- Production changes must follow the existing ServiceNow change management process.
- The platform team already operates Grafana Cloud for dashboards and alerting; Orderly must integrate with it.
- Critical incidents must page the on-call engineer through PagerDuty.
- Order processing failures must be retried automatically and surfaced for manual resolution when retries are exhausted.

## 8. Constraints and Technical Preferences

- Northwind runs its workloads on AWS in the us-east-1 region.
- The team of 12 engineers is experienced with Kotlin, Spring Boot and PostgreSQL.
- Infrastructure is managed with Terraform; source code is hosted in Bitbucket.
- Monthly infrastructure spend should stay below $18,000.

## 9. External Dependencies

- Stripe for payment authorization, capture and refunds.
- ShipFast 3PL REST API and webhooks for fulfilment.
- Snowflake analytics data warehouse.
- Loyalty platform event consumer.

## 10. Out of Scope

- Product catalog management.
- Marketing promotions engine.
- Customer accounts and storefront UI.
