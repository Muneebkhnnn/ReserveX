-- Door check-in. A timestamp rather than a new TicketStatus: a checked-in ticket is still SOLD, so ticket
-- counts, the per-customer limit and sales statistics keep working unchanged.
ALTER TABLE "Ticket" ADD COLUMN "checkedInAt" TIMESTAMP(3);
ALTER TABLE "Ticket" ADD COLUMN "checkedInBy" TEXT;
