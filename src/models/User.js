const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    username: { type: String, required: true, unique: true, index: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, default: null },
    role: { type: String, enum: ["employee", "manager"], default: "employee" },
    designation: { type: String, default: "supervisor" },
    location: { type: String, default: "All centres" },
    // Centres a CM handles bills for although nobody on their team works there.
    bill_locations: [{ type: String }],
    supervisor_id: { type: String, default: null },
    manager_id: { type: String, default: null },
    employee_code: { type: String, default: null },
    phone: { type: String, default: null },
    is_active: { type: Boolean, default: true },
    fcm_tokens: [{ type: String }],
    // First day at the current centre; null for people who were never moved.
    placed_from: { type: String, default: null },
    placement_history: [{ _id: false, from: String, until: String, location: String, designation: String }],
    took_over_from: { type: String, default: null },
    removed_at: { type: String, default: null },
    removed_username: { type: String, default: null },
  },
  { timestamps: true, collection: "users" }
);

module.exports = mongoose.models.User || mongoose.model("User", userSchema);
