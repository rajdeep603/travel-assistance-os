// What each voice-agent tool does, for people watching a call: a sentence for
// the agent activity panel and a short chip label for the live call board.

const LABELS: Record<string, [activity: string, chip: string]> = {
  search_providers: ["Searching the provider network", "Provider search"],
  book_appointment: ["Booking the appointment", "Booking"],
  confirm_appointment: ["Confirming the appointment", "Appointment confirmed"],
  cancel_appointment: ["Cancelling the appointment", "Appointment cancelled"],
  create_case: ["Opening an assistance case", "Case opened"],
  add_case_note: ["Adding a note to the case", "Case note"],
  get_case_status: ["Looking up the case", "Case lookup"],
  find_my_case: ["Finding the caller's case", "Case lookup"],
  get_claim_status: ["Looking up the claim", "Claim lookup"],
  check_coverage: ["Checking the policy coverage", "Coverage check"],
  search_knowledge: ["Checking the knowledge base", "Knowledge base"],
  record_hospital_update: ["Recording the hospital's update", "Hospital update"],
  record_followup: ["Recording the follow-up", "Follow-up"],
  send_upload_link: ["Sending a secure upload link", "Upload link sent"],
  confirm_log_receipt: ["Confirming the Letter of Guarantee arrived", "Letter confirmed"],
  find_guarantee: ["Finding the guarantee of payment", "Guarantee lookup"],
  resend_guarantee: ["Re-sending the guarantee to the hospital", "Guarantee re-sent"],
  request_guarantee_increase: ["Recording the request to raise the guarantee", "Top-up requested"],
  record_bill_agreement: ["Recording the hospital's answer on the bill", "Bill agreement"],
  record_payment_status: ["Recording the payer's answer on the invoice", "Payment status"],
  record_transport_assessment: ["Planning the medical transport home", "Transport plan"],
  lookup_case: ["Looking up the case", "Case lookup"],
  search_records: ["Searching the records", "Record search"],
  find_providers: ["Finding providers", "Provider search"],
  open_record: ["Opening it on screen", "Opened on screen"],
  verify_identity: ["Checking the caller's identity", "Identity check"],
  record_collection_outcome: ["Recording the outcome of the call", "Outcome"],
  send_payment_link: ["Sending the payment link", "Payment link sent"],
  hand_to_collector: ["Handing over to a collector", "Handover"],
  record_guarantee_status: ["Recording the insurer's answer on the guarantee", "Guarantee status"],
  send_document: ["Sending the document", "Document sent"],
  record_benefit_verification: ["Recording the insurer's answer on the cover", "Cover verified"],
  record_emergency_intake: ["Recording the emergency intake", "Emergency intake"],
  record_bed_acceptance: ["Recording the receiving hospital's answer", "Bed acceptance"],
  record_callback_outcome: ["Recording how the call-back went", "Call-back"],
  verify_member: ["Checking the member's identity", "Identity check"],
  verify_member_identity: ["Verifying the member (number, name, date of birth)", "Identity check"],
  lookup_member_case: ["Pulling up the member's file", "Member file"],
  verify_facility: ["Checking the facility in the provider file", "Facility check"],
  verify_patient: ["Verifying the patient (number, name, date of birth)", "Patient check"],
  lookup_patient_for_provider: ["Reading what the provider may know", "Provider file"],
  request_guarantee_of_payment: ["Logging the guarantee of payment request", "Guarantee request"],
  log_medical_update: ["Logging the medical update", "Medical update"],
  log_invoice_change: ["Logging the invoice change", "Invoice change"],
  record_provider_call: ["Saving the call outcome", "Call outcome"],
  verify_traveller: ["Identifying the traveller in Hero's system", "Traveller check"],
  lookup_traveller_file: ["Pulling up the traveller's file", "Traveller file"],
  open_hero_case: ["Opening the case in Hero Assist", "Case opened"],
  verify_hospital: ["Checking the hospital in Hero's network", "Hospital check"],
  verify_insured_patient: ["Identifying the patient in Hero's system", "Patient check"],
  lookup_patient_for_hospital: ["Pulling up what the hospital may know", "Patient cover"],
  request_hero_guarantee: ["Logging the guarantee of payment request", "Guarantee request"],
  log_hospital_update: ["Logging the hospital's medical update", "Medical update"],
  log_hospital_invoice_change: ["Logging the invoice correction", "Invoice change"],
  open_member_case: ["Opening a new case", "New case"],
  record_member_call: ["Recording the member call", "Member call"],
  verify_claim_caller: ["Checking who is calling (member, provider or broker)", "Caller verified"],
  record_status_enquiry: ["Recording the status enquiry", "Status enquiry"],
  record_document_request: ["Recording the provider's answer on the documents", "Documents requested"],
  send_provider_upload_link: ["Sending the provider the secure upload link", "Upload link sent"],
  record_invoice_followup: ["Recording the payer's answer on the invoice", "Invoice status"],
  hand_to_case_manager: ["Handing over to a case manager", "Handover"],
  record_benefit_check: ["Recording the insurer's answer on the benefits", "Benefits verified"],
  record_patient_request: ["Recording the patient's request", "Patient request"],
  check_traveller_coverage: ["Checking the voucher and coverage", "Coverage check"],
  find_care_nearby: ["Searching HAS's network nearby", "Care nearby"],
  open_assistance_case: ["Opening the assistance case", "New case"],
  hand_to_coordinator: ["Handing over to a coordinator", "Coordinator"],
  record_clinic_booking: ["Recording what the clinic agreed", "Clinic booking"],
  record_traveller_followup: ["Recording the follow-up", "Follow-up"],
  hand_to_care_team: ["Handing over to the care team", "Handover"],
  find_specialist: ["Searching the doctors' agendas", "Specialist search"],
  book_hospital_appointment: ["Booking the appointment in the hospital's agenda", "Appointment booked"],
  record_caller_request: ["Logging the caller's request", "Call logged"],
  hand_to_staff: ["Handing over to the hospital team", "Handover"],
  save_lead_profile: ["Recording the lead in Organo's sales system", "Lead saved"],
  check_visit_slots: ["Checking the site-visit slots", "Visit slots"],
  book_site_visit: ["Booking the site visit", "Visit booked"],
  send_whatsapp_info: ["Sending the details on WhatsApp", "WhatsApp sent"],
  record_lead_call: ["Recording how the call ended", "Lead call"],
  hand_to_sales_manager: ["Handing over to a relationship manager", "Handover"],
  save_investor_profile: ["Recording the profile in Wealth Munshi's CRM", "Profile saved"],
  check_discovery_slots: ["Checking the relationship manager's calendar", "Discovery-call times"],
  book_discovery_call: ["Booking the discovery call", "Discovery call booked"],
  send_whatsapp_followup: ["Sending the details on WhatsApp", "WhatsApp sent"],
  record_investor_call: ["Recording how the call ended", "Call outcome"],
  hand_to_relationship_manager: ["Handing over to the relationship team", "Handover"],
  // AMREF Flying Doctors (amref_* tools)
  amref_open_case: ["Opening the case in the control centre's CRM", "Case opened"],
  amref_transfer_to_coordinator: ["Handing over to the duty coordinator", "Handover"],
  amref_case_status: ["Looking up the case", "Case status"],
  amref_check_membership: ["Checking the membership", "Membership"],
  amref_record_call: ["Recording how the call ended", "Call outcome"],
  amref_log_hospital_update: ["Recording the hospital's answer on the case", "Hospital update"],
  amref_record_hospital_call: ["Recording how the call ended", "Call outcome"],
  // SunMed International (sunmed_* tools)
  sunmed_identify_caller: ["Checking who is calling against SunMed's lists", "Caller placed"],
  sunmed_case_status: ["Reading the case in SunMed's SharePoint", "Case status"],
  sunmed_new_request: ["Filing the request in SunMed's SharePoint", "Request filed"],
  sunmed_record_call: ["Recording how the call ended", "Call outcome"],
  sunmed_confirm_office: ["Confirming the office before naming the patient", "Office confirmed"],
  sunmed_record_followup: ["Recording the answer on the claim", "Answer recorded"],
  sunmed_send_instructions: ["Sending the e-mail with instructions", "Instructions sent"],
  // East West Rescue (ewr_* tools)
  ewr_open_case: ["Opening the case in the case system", "Case opened"],
  ewr_check_case: ["Checking the caller against the case", "Case check"],
  ewr_verify_client: ["Checking the client list", "Client check"],
  ewr_open_client_case: ["Opening the referred case", "Referred case opened"],
  ewr_client_case_status: ["Reading the client's case", "Case status"],
  ewr_confirm_hospital: ["Confirming the hospital", "Hospital confirmed"],
  ewr_record_hospital_update: ["Writing the hospital update on the case", "Hospital update"],
  ewr_hand_to_duty_coordinator: ["Passing to the duty coordinator", "Handover"],
  ewr_record_call: ["Recording how the call ended", "Call outcome"],
  transfer_to_human: ["Handing over to a person", "Handover"],
  end_call: ["Ending the call", "Call ended"],
};

const fallback = (name: string) => {
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** "check_coverage" → "Checking the policy coverage". */
export function toolActivityLabel(name: string): string {
  return LABELS[name]?.[0] ?? fallback(name);
}

/** "check_coverage" → "Coverage check". */
export function toolChipLabel(name: string): string {
  return LABELS[name]?.[1] ?? fallback(name);
}

const ABILITY_VERBS: Record<string, string> = {
  Searching: "Searches", Booking: "Books", Confirming: "Confirms", Cancelling: "Cancels", Opening: "Opens",
  Adding: "Adds", Looking: "Looks", Finding: "Finds", Checking: "Checks", Recording: "Records",
  Sending: "Sends", "Re-sending": "Re-sends", Planning: "Plans", Handing: "Hands", Ending: "Ends",
};

/** "check_coverage" → "Checks the policy coverage": what an agent with this tool can do. */
export function toolAbilityLabel(name: string): string {
  const activity = toolActivityLabel(name);
  const [first, ...rest] = activity.split(" ");
  const verb = ABILITY_VERBS[first];
  return verb ? [verb, ...rest].join(" ") : activity;
}
