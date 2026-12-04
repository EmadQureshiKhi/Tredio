-- Whether a ticket's account opened: NULL until its ticket expired and the chain was read, then true
-- or false. Everyone's sign-up caps skip tickets known never to have opened an account, so tickets
-- requested and left unused cannot hold the caps for everyone; each network's caps count every ticket.
ALTER TABLE activation_tickets ADD COLUMN IF NOT EXISTS opened BOOLEAN;
