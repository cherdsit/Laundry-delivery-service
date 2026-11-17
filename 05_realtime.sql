-- Let the apps receive live changes (row level security still decides who sees which row).
alter publication supabase_realtime add table orders, order_status_history;
