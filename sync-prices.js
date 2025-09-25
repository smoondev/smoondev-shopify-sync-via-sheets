require("dotenv").config();
require("@shopify/shopify-api/adapters/node");
const { shopifyApi, ApiVersion } = require("@shopify/shopify-api");
const { google } = require("googleapis");

// Configuration
const { SHOP_DOMAIN, SHOPIFY_ACCESS_TOKEN, GOOGLE_SHEETS_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY } = process.env;
const GOOGLE_SHEETS_RANGE = process.env.GOOGLE_SHEETS_RANGE || "Sheet1!A:C";

// Initialize Shopify and Google Sheets APIs
const shopify = shopifyApi({
  apiKey: "not-needed",
  apiSecretKey: "not-needed",
  scopes: ["read_products", "write_products"],
  hostName: "localhost",
  apiVersion: ApiVersion.October24,
  isEmbeddedApp: false,
  logger: {
    level: "error",
    httpRequests: false,
    timestamps: false,
  },
  future: {
    customerAddressDefaultFix: true,
    unstable_managedPricingSupport: true,
  },
});

const sheets = google.sheets({
  version: "v4",
  auth: new google.auth.GoogleAuth({
    credentials: {
      client_email: GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  }),
});

const session = { shop: SHOP_DOMAIN, accessToken: SHOPIFY_ACCESS_TOKEN };
const client = new shopify.clients.Graphql({ session });

// Helper functions
const calculatePrice = (price, margin) => Math.round(price * (1 + margin / 100) * 100) / 100;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Read Google Sheet data
async function readSheet() {
  console.log(`Reading from sheet: ${GOOGLE_SHEETS_ID}`);

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEETS_ID,
    range: GOOGLE_SHEETS_RANGE,
  });

  const rows = response.data.values?.slice(1) || [];
  return rows
    .filter((row) => row.length >= 3 && row[0] && row[1] && row[2])
    .map((row) => ({
      sku: row[0].trim(),
      price: parseFloat(row[1]),
      margin: parseFloat(row[2]),
    }))
    .filter((item) => !isNaN(item.price) && !isNaN(item.margin));
}

// Find variant by SKU
async function findVariant(sku) {
  const query = `
    query ($sku: String!) {
      productVariants(first: 1, query: $sku) {
        nodes { id sku price product { id title } }
      }
    }`;

  const { data } = await client.request(query, { variables: { sku: `sku:${sku}` } });
  return data.productVariants.nodes[0] || null;
}

// Update variant price
async function updatePrice(variantId, productId, newPrice) {
  const mutation = `
    mutation ($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price }
        userErrors { message }
      }
    }`;

  const { data } = await client.request(mutation, {
    variables: {
      productId,
      variants: [{ id: variantId, price: newPrice.toString() }],
    },
  });

  if (data.productVariantsBulkUpdate.userErrors.length > 0) {
    throw new Error(data.productVariantsBulkUpdate.userErrors.map((e) => e.message).join(", "));
  }

  return data.productVariantsBulkUpdate.productVariants[0];
}

// Main sync function
async function sync() {
  // Ensure all required env vars are set
  const required = { SHOPIFY_ACCESS_TOKEN, SHOP_DOMAIN, GOOGLE_SHEETS_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY };
  for (const [key, value] of Object.entries(required)) {
    if (!value) throw new Error(`${key} is required`);
  }

  const sheetData = await readSheet();
  console.log(`Processing ${sheetData.length} items\n`);

  const results = [];
  let successCount = 0;

  for (const item of sheetData) {
    console.log(`${item.sku}: $${item.price} + ${item.margin}%`);

    try {
      const newPrice = calculatePrice(item.price, item.margin);
      const variant = await findVariant(item.sku);

      if (!variant) {
        console.log(`Not found\n`);
        results.push({ sku: item.sku, status: "not_found" });
        continue;
      }

      if (parseFloat(variant.price) === newPrice) {
        console.log(`Already $${newPrice}\n`);
        results.push({ sku: item.sku, status: "unchanged" });
        continue;
      }

      await updatePrice(variant.id, variant.product.id, newPrice);
      console.log(`Updated: $${variant.price} → $${newPrice}\n`);

      successCount++;
      results.push({
        sku: item.sku,
        status: "updated",
        oldPrice: variant.price,
        newPrice,
      });
    } catch (error) {
      console.log(`Error: ${error.message}\n`);
      results.push({ sku: item.sku, status: "error", error: error.message });
    }

    await delay(500); // Rate limiting
  }

  console.log(`Updated: ${successCount}/${sheetData.length} variants`);
  return results;
}

// Run
sync()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Sync failed:", error.message);
    process.exit(1);
  });
