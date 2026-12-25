-- Group orders. Members add to the host's cart; every line remembers whose it is.
CREATE TABLE group_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL UNIQUE REFERENCES users ON DELETE CASCADE,
  code text NOT NULL UNIQUE,
  code_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE group_members (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,   -- one group at a time
  group_id uuid NOT NULL REFERENCES group_orders ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX group_members_group ON group_members (group_id);

ALTER TABLE cart_items ADD COLUMN added_by uuid REFERENCES users ON DELETE CASCADE;
UPDATE cart_items i SET added_by = c.user_id FROM carts c WHERE c.id = i.cart_id;
ALTER TABLE cart_items ALTER COLUMN added_by SET NOT NULL;
ALTER TABLE cart_items DROP CONSTRAINT cart_items_cart_id_dish_id_customization_key;
ALTER TABLE cart_items ADD UNIQUE (cart_id, added_by, dish_id, customization);

-- Who a line was for, as shown in the preview the host confirmed. NULL outside group orders.
ALTER TABLE order_items ADD COLUMN ordered_for text;
