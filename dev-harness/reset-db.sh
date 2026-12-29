#!/bin/bash
export PGPASSWORD=rx
IM=${REPO:-/home/claude/reserveX}/services/inventory-service/prisma/migrations
OM=${REPO:-/home/claude/reserveX}/services/order-service/prisma/migrations
P="psql -h localhost -U rx -v ON_ERROR_STOP=1 -q"
AM=${REPO:-/home/claude/reserveX}/services/auth-service/prisma/migrations
for d in auth_test inv_test ord_test; do $P -d $d -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;" >/dev/null; done
$P -d inv_test -f $IM/20260601120000_init/migration.sql -f $IM/20260910000000_add_event_price/migration.sql
$P -d inv_test -c "INSERT INTO \"Event\"(id,name,price) VALUES ('ev-old','Old Show',2500)" -c "INSERT INTO \"Ticket\"(id,\"eventId\",\"seatLabel\",\"updatedAt\") SELECT 'ticket-'||g,'ev-old','A'||g,NOW() FROM generate_series(1,5) g"
$P -d inv_test -f $IM/20261108000000_event_management/migration.sql -f $IM/20261120000000_ticket_owner_index/migration.sql -f $IM/20261221000000_event_outbox/migration.sql -f $IM/20261222000000_event_images/migration.sql -f $IM/20261224000000_ticket_check_in/migration.sql -f $IM/20261225000000_waitlist/migration.sql
$P -d ord_test -f $OM/20260601120000_init/migration.sql -f $OM/20260910000000_add_order_amount/migration.sql
$P -d ord_test -c "INSERT INTO \"Order\"(id,\"userId\",\"ticketId\",status,\"amountCents\") VALUES ('old-order','legacy-user','ticket-1','PAID',2500),('old-pending','legacy-user','ticket-2','PENDING',NULL)"
$P -d ord_test -f $OM/20261121000000_multi_ticket_orders/migration.sql
# the phase 3 database also holds a PAID legacy order, so the phase 4 migration is tested against existing data
$P -d ord_test -f $OM/20261221000000_event_cancellation_refunds/migration.sql -f $OM/20261222000000_order_paid_at/migration.sql -f $OM/20261223000000_event_update_notices/migration.sql -f $OM/20261224000000_promo_codes/migration.sql -f $OM/20261226000000_organizer_payouts/migration.sql -f $OM/20261227000000_external_refunds_disputes/migration.sql
$P -d inv_test -f $IM/20261227000000_ticket_void/migration.sql
$P -d auth_test -f $AM/20260601120000_init/migration.sql -f $AM/20261107120000_roles_and_auth_tokens/migration.sql
