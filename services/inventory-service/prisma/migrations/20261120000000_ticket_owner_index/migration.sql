-- CreateIndex
CREATE INDEX "Ticket_eventId_reservedBy_idx" ON "Ticket"("eventId", "reservedBy");
