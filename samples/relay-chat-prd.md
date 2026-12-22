# Relay — Nationwide Real-Time Chat Platform

Product Requirements Document · Version 1.3 · Owner: Community Products

## 1. Background

Civic Commons operates a national community network with 6 million registered members across the United States. Members currently coordinate through email digests and a slow forum. Relay will give members a real-time chat experience for neighbourhood groups, volunteer teams and direct conversations.

## 2. Business Objectives

- Increase weekly member engagement by 25% within two quarters of launch.
- Replace the legacy forum notification digest, reducing email delivery costs by at least $40,000 per year.
- Launch nationwide in a single release; a phased regional rollout is not planned.

## 3. Target Users

- Members aged 18+ across all US states using iOS, Android and modern web browsers.
- Volunteer coordinators who manage groups of up to 500 members.
- Trust & Safety moderators who review reported content.

## 4. Functional Requirements

- Members must be able to send and receive one-to-one direct messages in real time.
- Members must be able to create group conversations with up to 500 participants and manage membership.
- The system must show typing indicators and online presence for conversation participants.
- The system must provide read receipts for direct messages and delivery state for group messages.
- Members must be able to attach images and documents up to 25 MB to a message.
- Offline members must receive a push notification on iOS and Android when they receive a direct message or are mentioned in a group.
- Members must be able to search their message history by keyword and by participant.
- Members must be able to edit a sent message within 15 minutes and delete their own messages at any time.
- Members must be able to report a message; reported messages are queued for Trust & Safety review.
- Group coordinators must be able to mute or remove participants from a group.

## 5. Business Rules

- Only verified members may create group conversations.
- Deleted messages must be removed from all clients and search results within 60 seconds.
- A member who is removed from a group must immediately lose access to new messages in that group.
- Message history must be retained for 2 years, after which messages are permanently deleted.
- The product team would like to keep unlimited message history for premium groups.

## 6. Non-Functional Requirements

- Message delivery latency must be under 300 ms at p99 for recipients who are online within the United States.
- The messaging service must provide 99.95% monthly availability.
- Messages must never be lost once the sender receives an acknowledgement.
- Message ordering must be preserved within a conversation.
- The platform must support the full registered member base being active during national events, such as election nights.
- Search results should be returned within 1 second at p95.

## 7. Security and Compliance

- All traffic must use TLS 1.2 or later; data must be encrypted at rest.
- All member data must be stored in US regions only.
- Members authenticate with the existing Civic Commons identity provider using OpenID Connect.
- Moderator actions must be recorded in an audit log retained for 1 year.
- The system must protect against spam and abusive message flooding with per-member rate limits.

## 8. Operational Requirements

- The service must be operated 24x7 with an on-call rotation and escalation for critical incidents.
- Recovery point objective (RPO) of 5 minutes and recovery time objective (RTO) of 1 hour for regional outages.
- Releases must be deployable without downtime.

## 9. Constraints and Technical Preferences

- Civic Commons has an enterprise agreement with Microsoft Azure; Azure is the preferred cloud.
- The engineering team has 8 engineers experienced with TypeScript and .NET; the team has no production Kubernetes experience.
- Source code is hosted in the existing GitHub organization and the team currently uses GitHub Actions.
- Monthly infrastructure spend must not exceed $25,000 at launch.

## 10. External Dependencies

- Apple Push Notification service (APNs) and Firebase Cloud Messaging (FCM) for push notifications.
- Existing Civic Commons OpenID Connect identity provider.

## 11. Out of Scope

- Voice and video calling.
- End-to-end encrypted secret conversations.
- Message translation.
