// One-time migration: copies users + orders from Sanity → Supabase
// Run with: node scripts/migrate-sanity-to-supabase.mjs

import { createClient as createSanity } from '@sanity/client'
import { createClient as createSupabase } from '@supabase/supabase-js'
import { readFileSync } from 'fs'
import { resolve } from 'path'

// Load .env.local manually
const envFile = readFileSync(resolve(process.cwd(), '.env.local'), 'utf-8')
const env = Object.fromEntries(
  envFile.split('\n')
    .filter(l => l && !l.startsWith('#'))
    .map(l => l.split('=').map((v, i) => i === 0 ? v.trim() : l.slice(l.indexOf('=') + 1).trim()))
    .filter(([k]) => k)
)

const sanity = createSanity({
  projectId: env.NEXT_PUBLIC_SANITY_PROJECT_ID,
  dataset: env.NEXT_PUBLIC_SANITY_DATASET,
  apiVersion: '2024-01-01',
  token: env.SANITY_API_TOKEN,
  useCdn: false,
})

const supabase = createSupabase(
  env.NEXT_PUBLIC_SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
)

async function migrate() {
  console.log('Starting migration from Sanity → Supabase...\n')

  // ── 1. Migrate users ──────────────────────────────────────────────────
  console.log('Fetching users from Sanity...')
  const users = await sanity.fetch(
    `*[_type == "user"]{ _id, email, firstName, lastName, phone, passwordHash, googleId }`
  )
  console.log(`Found ${users.length} users`)

  let usersInserted = 0, usersSkipped = 0
  for (const u of users) {
    if (!u.email) { usersSkipped++; continue }
    const { error } = await supabase.from('profiles').upsert({
      email: u.email,
      first_name: u.firstName || null,
      last_name: u.lastName || null,
      phone: u.phone || null,
      password_hash: u.passwordHash || null,
      google_id: u.googleId || null,
    }, { onConflict: 'email', ignoreDuplicates: true })
    if (error) { console.warn(`  Skipped user ${u.email}:`, error.message); usersSkipped++ }
    else usersInserted++
  }
  console.log(`Users: ${usersInserted} inserted, ${usersSkipped} skipped\n`)

  // ── 2. Migrate orders ─────────────────────────────────────────────────
  console.log('Fetching orders from Sanity...')
  const orders = await sanity.fetch(`
    *[_type == "order"] | order(_createdAt asc) {
      _id, _createdAt, orderId, status,
      customer, shippingAddress,
      subtotal, shippingCost, total,
      payfastPaymentId, courierGuyTrackingId, notes,
      items[]{ productId, name, price, quantity }
    }
  `)
  console.log(`Found ${orders.length} orders`)
  if (orders.length > 0) console.log('Sample order fields:', JSON.stringify(orders[0], null, 2))

  let ordersInserted = 0, ordersSkipped = 0
  for (const o of orders) {
    if (!o.orderId) { console.log(`  No orderId on order:`, JSON.stringify(o).slice(0, 200)); ordersSkipped++; continue }

    // Check if already migrated
    const { data: exists, error: existsErr } = await supabase
      .from('orders').select('id').eq('order_id', o.orderId).maybeSingle()
    if (existsErr) console.log(`  exists check error for ${o.orderId}:`, existsErr.message)
    if (exists) { console.log(`  Already exists: ${o.orderId}`); ordersSkipped++; continue }

    const { data: inserted, error: orderErr } = await supabase
      .from('orders')
      .insert({
        order_id: o.orderId,
        status: o.status || 'pending',
        customer_email: o.customer?.email || '',
        customer_first_name: o.customer?.firstName || null,
        customer_last_name: o.customer?.lastName || null,
        customer_phone: o.customer?.phone || null,
        shipping_street: o.shippingAddress?.street || null,
        shipping_suburb: o.shippingAddress?.suburb || null,
        shipping_city: o.shippingAddress?.city || null,
        shipping_province: o.shippingAddress?.province || null,
        shipping_postal_code: o.shippingAddress?.postalCode || null,
        subtotal: o.subtotal || null,
        shipping_cost: o.shippingCost || null,
        total: o.total || null,
        payfast_payment_id: o.payfastPaymentId || null,
        courier_guy_tracking_id: o.courierGuyTrackingId || null,
        notes: o.notes || null,
        created_at: o._createdAt,
      })
      .select('id')
      .single()

    if (orderErr || !inserted) {
      console.warn(`  Skipped order ${o.orderId}:`, orderErr?.message)
      ordersSkipped++
      continue
    }

    // Insert line items
    if (Array.isArray(o.items) && o.items.length > 0) {
      await supabase.from('order_items').insert(
        o.items.map(i => ({
          order_id: inserted.id,
          product_id: i.productId || null,
          name: i.name || 'Unknown item',
          price: i.price || 0,
          quantity: i.quantity || 1,
        }))
      )
    }

    ordersInserted++
    process.stdout.write(`  ✓ ${o.orderId}\n`)
  }
  console.log(`\nOrders: ${ordersInserted} inserted, ${ordersSkipped} skipped`)
  console.log('\nMigration complete.')
}

migrate().catch(err => { console.error('Migration failed:', err); process.exit(1) })
